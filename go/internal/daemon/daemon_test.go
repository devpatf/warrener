package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/wg/wgtest"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

// ---- fakes ----

type fakeNFT struct {
	mu      sync.Mutex
	scripts []string
}

func (f *fakeNFT) Apply(_ context.Context, s string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scripts = append(f.scripts, s)
	return nil
}

func (f *fakeNFT) ListTableJSON(context.Context, string) ([]byte, error) {
	return []byte(`{"nftables":[{"counter":{"name":"pol_p1","packets":5,"bytes":300}}]}`), nil
}

func (f *fakeNFT) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.scripts)
}

func (f *fakeNFT) last() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.scripts) == 0 {
		return ""
	}
	return f.scripts[len(f.scripts)-1]
}

type fakeSysctl struct {
	mu sync.Mutex
	m  map[string]string
}

func (f *fakeSysctl) Get(k string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if v, ok := f.m[k]; ok {
		return v, nil
	}
	return "0", nil
}

func (f *fakeSysctl) Set(k, v string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.m[k] = v
	return nil
}

type fakeDNS struct {
	mu      sync.Mutex
	updates int
	cfg     *netmap.GatewayDNS
}

func (f *fakeDNS) Update(c *netmap.GatewayDNS) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.updates++
	f.cfg = c
	return nil
}
func (f *fakeDNS) Close() {}

func quietLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

type rig struct {
	d    *Daemon
	host *wgtest.Host
	nft  *fakeNFT
	sys  *fakeSysctl
	dns  *fakeDNS
	now  time.Time
}

func newRig(t *testing.T, opt Options) *rig {
	t.Helper()
	r := &rig{host: wgtest.New(), nft: &fakeNFT{}, sys: &fakeSysctl{m: map[string]string{}}, dns: &fakeDNS{},
		now: time.Date(2026, 11, 21, 12, 0, 0, 0, time.UTC)}
	if opt.StateDir == "" {
		opt.StateDir = t.TempDir()
	}
	if opt.Socket == "" {
		opt.Socket = testSocket(t, t.TempDir())
	}
	r.d = New(opt, quietLog(), Deps{Host: r.host, NFT: r.nft, Sysctl: r.sys, DNS: r.dns, Now: func() time.Time { return r.now }})
	st, err := r.d.store.Load()
	if err != nil {
		t.Fatal(err)
	}
	r.d.st = st
	return r
}

func genKey(t *testing.T) wgtypes.Key {
	k, err := wgtypes.GeneratePrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func gatewayMap(t *testing.T, now time.Time) (*netmap.GatewayMap, []wgtypes.Key) {
	k1, k2 := genKey(t).PublicKey(), genKey(t).PublicKey()
	past, future := now.Add(-time.Minute), now.Add(time.Hour)
	return &netmap.GatewayMap{
		Gateway:   netmap.GatewayInfo{ID: "gw", Name: "gw1"},
		Interface: netmap.GatewayInterface{Name: "wrn0", ListenPort: 51820, MTU: 1420, Addresses: []string{"100.64.0.1/16", "fd3a:12:34:100::1/56"}},
		Peers: []netmap.GatewayPeerCfg{
			{ID: "a", Name: "cobalt", PublicKey: k1.String(), AllowedIPs: []string{"100.64.1.7/32", "fd3a:12:34:100::7/128", "192.168.1.0/24"}, ExpiresAt: &future},
			{ID: "b", Name: "laptop", PublicKey: k2.String(), AllowedIPs: []string{"100.64.1.8/32"}, ExpiresAt: &past},
		},
		Firewall: netmap.Firewall{Rules: []netmap.Rule{{PolicyID: "p1", Name: "ssh", Src4: []string{"100.64.1.0/24"},
			Dst4: []string{"100.64.1.7/32"}, Services: []netmap.Service{{Protocol: "tcp", Ports: "22"}}}}},
		DNS: &netmap.GatewayDNS{Listen: []string{"100.64.0.1", "fd3a:12:34:100::1"}},
	}, []wgtypes.Key{k1, k2}
}

// ---- tests ----

func TestApplyGateway(t *testing.T) {
	r := newRig(t, Options{Gateway: true})
	m, keys := gatewayMap(t, r.now)
	if err := r.d.applyGateway(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	link := r.host.Links["wrn0"]
	if link == nil || link.Dev.ListenPort != 51820 || len(link.Dev.Peers) != 1 || link.Dev.Peers[0].PublicKey != keys[0] {
		t.Fatalf("device = %+v", link)
	}
	// Only the subnet outside the interface prefixes gets a route.
	if len(link.Routes) != 1 || link.Routes[0].String() != "192.168.1.0/24" {
		t.Errorf("routes = %v", link.Routes)
	}
	if r.sys.m["net.ipv4.ip_forward"] != "1" || r.sys.m["net.ipv6.conf.all.forwarding"] != "1" {
		t.Errorf("sysctls = %v", r.sys.m)
	}
	if r.nft.count() != 1 || !strings.Contains(r.nft.last(), `counter name "pol_p1"`) || !strings.Contains(r.nft.last(), "packets 5 bytes 300") {
		t.Errorf("nft = %s", r.nft.last())
	}
	if r.dns.updates != 1 {
		t.Errorf("dns updates = %d", r.dns.updates)
	}
	// Idempotent: same map → no nft reload, no wg calls.
	r.host.Reset()
	if err := r.d.applyGateway(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	if r.nft.count() != 1 || len(r.host.Calls) != 0 {
		t.Errorf("re-apply: nft=%d calls=%v", r.nft.count(), r.host.Calls)
	}
	// Local expiry: cobalt's session ends → periodic prunes it.
	r.d.rt.gwMap = m
	r.d.rt.applied = mustEnv(t, netmap.KindGateway, m)
	r.now = r.now.Add(2 * time.Hour)
	r.d.periodic(context.Background())
	if n := len(r.host.Links["wrn0"].Dev.Peers); n != 0 {
		t.Errorf("expired peer not pruned: %d peers", n)
	}
	// Status report contains counters keyed by policy id.
	rep := r.d.statusReport(context.Background())
	if len(rep.PolicyCounters) != 1 || rep.PolicyCounters[0].PolicyID != "p1" || rep.PolicyCounters[0].Packets != 5 {
		t.Errorf("counters = %+v", rep.PolicyCounters)
	}
}

func mustEnv(t *testing.T, kind string, m any) *netmap.Envelope {
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	h, _ := netmap.CanonicalHash(b)
	return &netmap.Envelope{Revision: 7, Hash: h, Kind: kind, Map: b}
}

func peerMap(t *testing.T) *netmap.PeerMap {
	return &netmap.PeerMap{
		Peer:      netmap.PeerInfo{ID: "p", Name: "cobalt", Kind: "machine", NetworkID: "n", DNSName: "cobalt.home.warrener.internal"},
		Interface: netmap.PeerInterface{Name: "wrn0", Addresses: []string{"100.64.1.7/32", "fd3a:12:34:100::7/128"}, MTU: 1380},
		Gateway: &netmap.GatewayPeer{PublicKey: genKey(t).PublicKey().String(), Endpoint: "127.0.0.1:51820", KeepaliveSeconds: 25,
			AllowedIPs: []string{"100.64.0.1/32", "fd3a:12:34:100::1/128", "100.64.2.0/24", "192.168.88.0/24"}},
		Routes: &netmap.PeerRoutes{Advertise: []netmap.AdvertisedRoute{
			{CIDR: "10.10.0.0/24", Mode: "masquerade", Status: "approved"},
			{CIDR: "10.11.0.0/24", Mode: "masquerade", Status: "pending"},
		}},
	}
}

func TestApplyPeerSkipsLocalOverlap(t *testing.T) {
	r := newRig(t, Options{})
	r.host.Local = parsePfx("192.168.88.0/24")
	m := peerMap(t)
	if err := r.d.applyPeer(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	link := r.host.Links["wrn0"]
	var routes []string
	for _, p := range link.Routes {
		routes = append(routes, p.String())
	}
	if strings.Join(routes, ",") != "100.64.0.1/32,100.64.2.0/24,fd3a:12:34:100::1/128" {
		t.Errorf("routes = %v", routes)
	}
	// WireGuard still has every allowedIP.
	if p := link.Dev.Peers[0]; len(p.AllowedIPs) != 4 || p.Endpoint == nil || p.PersistentKeepaliveInterval != 25*time.Second {
		t.Errorf("peer = %+v", p)
	}
	// Approved masquerade route → router table + forwarding.
	if !strings.Contains(r.nft.last(), "ip daddr { 10.10.0.0/24 } masquerade") || strings.Contains(r.nft.last(), "10.11.0.0") {
		t.Errorf("router nft = %s", r.nft.last())
	}
	if r.sys.m["net.ipv4.ip_forward"] != "1" {
		t.Errorf("forwarding not enabled")
	}

	r2 := newRig(t, Options{AcceptLocalOverlap: true})
	r2.host.Local = parsePfx("192.168.88.0/24")
	if err := r2.d.applyPeer(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	if n := len(r2.host.Links["wrn0"].Routes); n != 4 {
		t.Errorf("accept-local-overlap: %d routes", n)
	}

	// Teardown removes link, router table and restores forwarding.
	r.d.rt.peerMap = m
	r.d.teardown(context.Background())
	if _, ok := r.host.Links["wrn0"]; ok {
		t.Error("link not deleted")
	}
	if !strings.Contains(r.nft.last(), "delete table inet warrener_router") || r.sys.m["net.ipv4.ip_forward"] != "0" {
		t.Errorf("teardown nft=%q fwd=%v", r.nft.last(), r.sys.m)
	}
}

func TestApplyPeerNullGateway(t *testing.T) {
	r := newRig(t, Options{})
	m := peerMap(t)
	_ = r.d.applyPeer(context.Background(), m)
	m.Gateway = nil
	r.d.applyEnvelope(context.Background(), mustEnv(t, netmap.KindPeer, m))
	if _, ok := r.host.Links["wrn0"]; ok {
		t.Error("interface must be down without a gateway")
	}
	r.d.session = &session{}
	r.d.st.Mode, r.d.st.AgentToken, r.d.st.ServerURL = ipc.ModeMachine, "wpt_x", "http://x"
	if s := r.d.Status(); s.State != ipc.StateConnecting || !strings.Contains(s.Error, "gateway") {
		t.Errorf("status = %+v", s)
	}
	r.d.session = nil
}

func parsePfx(ss ...string) (out []netip.Prefix) {
	for _, s := range ss {
		p, _ := netmap.ParsePrefix(s)
		out = append(out, p)
	}
	return out
}

// ---- long-poll ----

func TestPollerLongPoll(t *testing.T) {
	var calls atomic.Int32
	env := netmap.Envelope{Revision: 3, Hash: "h3", Kind: "peer", Map: json.RawMessage(`{"peer":{"id":"p"}}`)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer wpt_x" || r.URL.Path != "/api/agent/v1/netmap" {
			w.WriteHeader(400)
			return
		}
		switch calls.Add(1) {
		case 1:
			if r.URL.Query().Get("since") != "0" {
				t.Errorf("since = %s", r.URL.Query().Get("since"))
			}
			w.WriteHeader(http.StatusNotModified)
		case 2:
			w.WriteHeader(500) // transient → backoff
		case 3:
			_ = json.NewEncoder(w).Encode(env)
		case 4:
			if r.URL.Query().Get("since") != "3" || r.URL.Query().Get("hash") != "h3" {
				t.Errorf("cursor not advanced: %s", r.URL.RawQuery)
			}
			w.WriteHeader(401)
			_ = json.NewEncoder(w).Encode(map[string]any{"statusCode": 401, "message": "expired", "code": "SESSION_EXPIRED"})
		}
	}))
	defer srv.Close()

	var mu sync.Mutex
	since, hash := int64(0), ""
	p := &Poller{
		Agent:   api.NewAgent(srv.URL, api.StaticToken("wpt_x")),
		Log:     quietLog(),
		Backoff: Backoff{Min: time.Millisecond, Max: 5 * time.Millisecond},
		Cursor:  func() (int64, string) { mu.Lock(); defer mu.Unlock(); return since, hash },
	}
	out := make(chan *netmap.Envelope, 1)
	errc := make(chan error, 1)
	go func() { errc <- p.Run(context.Background(), out) }()
	select {
	case got := <-out:
		if got.Revision != 3 || got.Hash != "h3" {
			t.Errorf("env = %+v", got)
		}
		mu.Lock()
		since, hash = got.Revision, got.Hash
		mu.Unlock()
	case <-time.After(5 * time.Second):
		t.Fatal("no envelope")
	}
	select {
	case err := <-errc:
		var ae authError
		if !errors.As(err, &ae) || ae.code != "SESSION_EXPIRED" {
			t.Errorf("err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("poller did not stop on 401")
	}
	if calls.Load() != 4 {
		t.Errorf("calls = %d", calls.Load())
	}
}

func TestBackoff(t *testing.T) {
	b := Backoff{Min: 100 * time.Millisecond, Max: time.Second}
	for i := 0; i < 10; i++ {
		d := b.Next()
		if d < 50*time.Millisecond || d > time.Second {
			t.Fatalf("attempt %d: %v out of range", i, d)
		}
	}
	b.Reset()
	if d := b.Next(); d > 100*time.Millisecond {
		t.Errorf("after reset: %v", d)
	}
}

func TestHandleAuthDevice(t *testing.T) {
	r := newRig(t, Options{})
	r.d.st.Mode, r.d.st.AgentToken = ipc.ModeDevice, "wpt_x"
	r.d.handleAuth(context.Background(), api.CodeSessionExpired)
	if s := r.d.Status(); s.State != ipc.StateExpired {
		t.Errorf("state = %s", s.State)
	}
	r.d.st.Expired = false
	r.d.handleAuth(context.Background(), api.CodeTokenRevoked)
	if s := r.d.Status(); s.State != ipc.StateLoggedOut {
		t.Errorf("state = %s", s.State)
	}
	r3 := newRig(t, Options{})
	r3.d.st.Mode, r3.d.st.AgentToken, r3.d.st.ServerURL = ipc.ModeMachine, "wpt_y", "http://x"
	r3.d.st.LastMap = &netmap.Envelope{Revision: 7, Hash: "abc"}
	r3.d.handleAuth(context.Background(), api.CodePeerDisabled)
	if s := r3.d.Status(); s.State != ipc.StateError || !strings.Contains(s.Error, "disabled") {
		t.Errorf("machine state = %+v", s)
	}
	// After re-enabling, the poll must not resume from the old cursor (the server would answer
	// 304 for the unchanged map while the interface is already torn down).
	if rev, hash := r3.d.cursor(); rev != 0 || hash != "" {
		t.Errorf("cursor after PEER_DISABLED = %d/%q, want reset", rev, hash)
	}
}

// ---- IPC ----

func TestIPCNetmapFile(t *testing.T) {
	requirePipes(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "peer.json")
	m := peerMap(t)
	m.Routes = nil
	b, _ := json.Marshal(m)
	if err := os.WriteFile(file, b, 0o600); err != nil {
		t.Fatal(err)
	}
	sock := testSocket(t, dir)
	r := newRig(t, Options{NetmapFile: file, Socket: sock, StateDir: dir})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- r.d.Run(ctx) }()
	defer func() {
		cancel()
		<-done
	}()

	c := ipc.NewClient(sock)
	var st *ipc.Status
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s, err := c.Status(context.Background())
		if err == nil && s.Peer != nil && s.Peer.Name == "cobalt" {
			st = s
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if st == nil {
		t.Fatal("daemon did not apply the netmap file")
	}
	// No handshake in the fake → connecting, with peer info from the map.
	if st.State != ipc.StateConnecting || st.Peer.IPv4 != "100.64.1.7" || st.Peer.DNSName != "cobalt.home.warrener.internal" || st.Mode != ipc.ModeMachine {
		t.Errorf("status = %+v", st)
	}
	if runtime.GOOS != "windows" { // Windows: pipe and state directory are protected by ACLs
		if fi, err := os.Stat(sock); err != nil || fi.Mode().Perm() != 0o660 {
			t.Errorf("socket mode = %v %v", fi.Mode(), err)
		}
		if fi, err := os.Stat(filepath.Join(dir, "state.json")); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("state mode = %v %v", fi, err)
		}
	}

	// Watch delivers the current status immediately.
	wctx, wcancel := context.WithTimeout(context.Background(), 2*time.Second)
	got := 0
	_ = c.Watch(wctx, func(ipc.Status) bool { got++; return false })
	wcancel()
	if got != 1 {
		t.Errorf("watch delivered %d", got)
	}

	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		_, err := c.MachineEnroll(context.Background(), ipc.MachineEnrollRequest{ServerURL: "http://x", EnrollmentKey: "wek_x"})
		if !ipc.IsCode(err, ipc.CodeForbidden) {
			t.Errorf("non-root enroll: %v", err)
		}
	}

	s, err := c.Down(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if s.State != ipc.StateDisconnected {
		t.Errorf("after down: %s", s.State)
	}
	if _, ok := r.host.Links["wrn0"]; ok {
		t.Error("down did not remove the interface")
	}
	var saved state.State
	raw, _ := os.ReadFile(filepath.Join(dir, "state.json"))
	_ = json.Unmarshal(raw, &saved)
	if !saved.Down || saved.PrivateKey == "" {
		t.Errorf("state = %+v", saved)
	}
	if _, err := c.Up(context.Background(), ipc.UpRequest{}); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if r.host.Peer("wrn0", mustKey(m.Gateway.PublicKey)) != nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Error("up did not re-apply the map")
}

func mustKey(s string) wgtypes.Key {
	k, _ := wgtypes.ParseKey(s)
	return k
}

// ---- device session over IPC against a fake server ----

func TestDeviceSession(t *testing.T) {
	requirePipes(t)
	var devicesCalls atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/agent/v1/devices", func(w http.ResponseWriter, r *http.Request) {
		devicesCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer at-1" {
			w.WriteHeader(401)
			return
		}
		var req api.DeviceRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.PublicKey == "" || req.Hostname == "" {
			w.WriteHeader(400)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"peerId": "p1", "token": "wpt_dev", "networkId": "n1", "name": "laptop",
			"ipv4": "100.64.5.2", "ipv6": "fd3a::5:2", "expiresAt": time.Now().Add(8 * time.Hour).UTC().Format(time.RFC3339)})
	})
	mux.HandleFunc("GET /api/v1/networks", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"items": []map[string]string{{"id": "n1", "name": "Home", "color": "teal"}}, "total": 1})
	})
	mux.HandleFunc("GET /api/agent/v1/netmap", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer wpt_dev" {
			w.WriteHeader(401)
			return
		}
		<-r.Context().Done()
	})
	mux.HandleFunc("POST /api/agent/v1/status", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	srv := httptest.NewServer(mux)
	defer srv.Close()

	dir := t.TempDir()
	sock := testSocket(t, dir)
	r := newRig(t, Options{Socket: sock, StateDir: dir})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- r.d.Run(ctx) }()
	defer func() {
		cancel()
		<-done
	}()
	c := ipc.NewClient(sock)
	waitSock(t, c)
	s, err := c.Status(context.Background())
	if err != nil || s.State != ipc.StateUnconfigured {
		t.Fatalf("initial = %+v %v", s, err)
	}
	s, err = c.DeviceSession(context.Background(), ipc.DeviceSessionRequest{ServerURL: srv.URL, AccessToken: "at-1", RefreshToken: "rt-1"})
	if err != nil {
		t.Fatal(err)
	}
	if s.Mode != ipc.ModeDevice || s.Peer == nil || s.Peer.ID != "p1" || s.Network == nil || s.Network.Name != "Home" || s.ExpiresAt == nil {
		t.Errorf("status = %+v", s)
	}
	nets, err := c.Networks(context.Background())
	if err != nil || len(nets) != 1 || nets[0].ID != "n1" {
		t.Errorf("networks = %v %v", nets, err)
	}
	if devicesCalls.Load() != 1 {
		t.Errorf("devices calls = %d", devicesCalls.Load())
	}
}

func waitSock(t *testing.T, c *ipc.Client) {
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := c.Status(context.Background()); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("daemon socket not ready")
}

func TestApplyPeerIPv6DisabledRunsIPv4Only(t *testing.T) {
	r := newRig(t, Options{})
	r.host.RefuseIPv6 = true // the kernel answers EACCES like with disable_ipv6=1
	var logs strings.Builder
	r.d.log = slog.New(slog.NewTextHandler(&logs, nil))
	m := peerMap(t)
	for i := 0; i < 3; i++ {
		if err := r.d.applyPeer(context.Background(), m); err != nil {
			t.Fatalf("apply %d: %v", i, err)
		}
	}
	link := r.host.Links["wrn0"]
	for _, p := range append(link.Addrs, link.Routes...) {
		if p.Addr().Is6() {
			t.Errorf("IPv6 configured: %v", p)
		}
	}
	if len(link.Addrs) != 1 || len(link.Routes) == 0 {
		t.Errorf("addrs=%v routes=%v", link.Addrs, link.Routes)
	}
	if n := strings.Count(logs.String(), "IPv6 disabled on this host; running IPv4-only"); n != 1 {
		t.Errorf("warning logged %d times:\n%s", n, logs.String())
	}
	for k := range r.sys.m {
		if strings.Contains(k, "disable_ipv6") {
			t.Errorf("host sysctl %s touched", k)
		}
	}
	if got := only4Addrs([]string{"100.64.0.1", "fd3a:12:34:100::1"}); len(got) != 1 || got[0] != "100.64.0.1" {
		t.Errorf("only4Addrs = %v", got)
	}
}

func TestApplyGatewayIPv6Disabled(t *testing.T) {
	r := newRig(t, Options{Gateway: true})
	r.host.IPv6Off = true
	m, _ := gatewayMap(t, r.now)
	if err := r.d.applyGateway(context.Background(), m); err != nil {
		t.Fatalf("apply: %v", err)
	}
	for _, p := range r.host.Links["wrn0"].Addrs {
		if p.Addr().Is6() {
			t.Errorf("IPv6 address configured: %v", p)
		}
	}
	if r.dns.cfg == nil || len(r.dns.cfg.Listen) == 0 {
		t.Fatalf("DNS not configured: %+v", r.dns.cfg)
	}
	for _, a := range r.dns.cfg.Listen {
		if strings.Contains(a, ":") {
			t.Errorf("DNS listens on IPv6 %s", a)
		}
	}
}

// A machine whose peer was deleted on the server (401 TOKEN_REVOKED) must enroll afresh with
// `wrn up --key`, instead of being treated as "already enrolled".
func TestReenrollAfterTokenRevoked(t *testing.T) {
	var enrolls atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/agent/v1/enroll", func(w http.ResponseWriter, r *http.Request) {
		n := enrolls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "machine", "peerId": fmt.Sprintf("p-new-%d", n), "token": "wpt_new",
			"networkId": "n1", "name": "raven", "ipv4": "100.64.2.9", "ipv6": "fd3a::2:9"})
	})
	mux.HandleFunc("GET /api/agent/v1/netmap", func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	mux.HandleFunc("POST /api/agent/v1/status", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	mux.HandleFunc("PUT /api/agent/v1/routes", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"routes": []any{}})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	r := newRig(t, Options{})
	r.d.st.Mode, r.d.st.ServerURL, r.d.st.AgentToken = ipc.ModeMachine, srv.URL, "wpt_old"
	r.d.st.PeerID, r.d.st.Name, r.d.st.IPv4 = "p-old", "raven", "100.64.2.5"
	defer func() {
		r.d.ctl.Lock()
		r.d.stopSessionLocked(false)
		r.d.ctl.Unlock()
	}()

	r.d.handleAuth(context.Background(), api.CodeTokenRevoked)
	s := r.d.Status()
	if s.State != ipc.StateError || !strings.Contains(s.Error, "wrn up --key") {
		t.Errorf("after revocation: %+v", s)
	}
	if s.Peer != nil && (s.Peer.ID == "p-old" || s.Peer.IPv4 == "100.64.2.5") {
		t.Errorf("status still shows the deleted peer: %+v", s.Peer)
	}
	if r.d.st.AgentToken != "" || r.d.st.PrivateKey == "" {
		t.Errorf("state after revocation: token=%q key kept=%v", r.d.st.AgentToken, r.d.st.PrivateKey != "")
	}

	root := context.WithValue(context.Background(), credKey{}, PeerCred{Known: true, UID: 0, Admin: true})
	body, _ := json.Marshal(ipc.MachineEnrollRequest{ServerURL: srv.URL, EnrollmentKey: "wek_x", Name: "raven"})
	if err := r.d.machineEnroll(root, body); err != nil {
		t.Fatal(err)
	}
	if enrolls.Load() != 1 || r.d.st.PeerID != "p-new-1" || r.d.st.AgentToken != "wpt_new" {
		t.Errorf("not re-enrolled: calls=%d state=%+v", enrolls.Load(), r.d.st)
	}
	if s := r.d.Status(); s.State == ipc.StateError {
		t.Errorf("still error after enrolling: %+v", s)
	}

	// A healthy enrollment + --key is idempotent (no new enrollment, routes only)...
	if err := r.d.machineEnroll(root, body); err != nil || enrolls.Load() != 1 {
		t.Errorf("healthy re-run enrolled again: calls=%d err=%v", enrolls.Load(), err)
	}
	// ...but a token in a fatal state (e.g. disabled/revoked) is not "already enrolled".
	r.d.setFatal("peer disabled by an administrator")
	if err := r.d.machineEnroll(root, body); err != nil || enrolls.Load() != 2 {
		t.Errorf("fatal state did not enroll afresh: calls=%d err=%v", enrolls.Load(), err)
	}
}
