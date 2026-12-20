// Package daemon implements `wrn daemon`: the long-running agent for devices,
// machines and the gateway. It owns the WireGuard interface, long-polls the
// netmap, reports status and serves the local IPC API (docs/contracts.md §5).
package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/fwcompat"
	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/internal/nft"
	"github.com/devpatf/warrener/go/internal/resolved"
	"github.com/devpatf/warrener/go/internal/router"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/version"
	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

// Options configure the daemon.
type Options struct {
	// Instance names the interface, tables, state and socket (several daemons per host, one per installation).
	Instance           instance.Instance
	Gateway            bool   // --gateway
	NetmapFile         string // static map instead of the server (dev/test aid)
	StateDir           string
	Socket             string
	SocketGroup        string // default "warrener"
	AcceptLocalOverlap bool
	PrivateKeyFile     string // dev aid: use this key instead of the generated one
	ForceUserspace     bool

	// Gateway enrollment (first start).
	ServerURL  string
	EnrollKey  string
	Endpoint   string
	ListenPort int
	Name       string

	StatusInterval time.Duration // default 30 s (gateway 15 s)
	DNSPort        int           // default 53
}

// DNSServer is the gateway resolver (fake in tests).
type DNSServer interface {
	Update(cfg *netmap.GatewayDNS) error
	Close()
}

// SplitDNS sends the overlay's DNS zones to the network's resolvers on a device or machine:
// systemd-resolved routing domains on Linux (resolved.Manager), NRPT rules on Windows (nrpt.Manager).
type SplitDNS interface {
	Apply(ctx context.Context, iface string, cfg resolved.Config) error
	Revert(ctx context.Context, iface string) error
}

// Deps are the OS-facing dependencies (replaced by fakes in tests).
type Deps struct {
	Host     wg.Host
	NFT      nft.Runner
	Sysctl   router.Sysctl
	DNS      DNSServer
	Resolved SplitDNS
	IPTables fwcompat.Runner // nil: never touch iptables (tests)
	// ExitDNS is the exit node's DNS forwarder on its transfer addresses (nil: none).
	ExitDNS DNSServer
	Now     func() time.Time
}

// Daemon is the running agent.
type Daemon struct {
	opt   Options
	log   *slog.Logger
	store *state.Store
	deps  Deps

	fwd    *router.Forwarding
	router *router.Router
	compat *fwcompat.Manager

	ctl sync.Mutex // serialises control operations (IPC mutations, session start/stop)
	// tokMu serialises OAuth refreshes: refresh tokens rotate, and presenting the same one
	// twice (two concurrent callers) counts as reuse on the server and revokes the login.
	tokMu sync.Mutex

	mu       sync.Mutex
	st       *state.State
	rt       rtState
	notifyCh chan struct{}
	// reapply asks the running session to apply the current map again (a local setting changed).
	reapply chan struct{}

	session *session // written with ctl and mu held; read under either
	started time.Time
}

// rtState is volatile status not persisted.
type rtState struct {
	applied      *netmap.Envelope
	appliedKind  string
	peerMap      *netmap.PeerMap
	gwMap        *netmap.GatewayMap
	applyErr     string
	lastErr      string
	fatal        string // state error that stops the session (revoked, disabled)
	counterNames map[string]string
	nftKey       string
	activePeers  string
	userspace    bool
	dnsWarned    bool
	v4OnlyWarned bool

	// Device-session renewal (renew.go).
	renewing     bool      // POST /devices in flight: the agent token is about to rotate
	renewedAt    time.Time // last successful renewal
	renewRetryAt time.Time // earliest next attempt after a failure
	renewErr     string    // last renewal failure, cleared on success

	// Retrying a failed netmap apply (e.g. the host changed underneath us).
	applyRetryAt time.Time
	applyBackoff Backoff

	// Routing all traffic (contracts §4): fullTunnel = the default route goes through the tunnel;
	// fullTunnelChecked = leftovers of a previous run were cleaned up; exitTable = inet warrener_exit is set.
	fullTunnel        bool
	fullTunnelChecked bool
	exitTable         bool

	// Exit nodes: exitNode = this machine's exit-node side is configured; gatewayExits = the gateway has GRE
	// links to exit nodes; exitSync keeps the server's exit-profile selection in step; exitWithdrawn = PUT /exit
	// {advertise:false} was sent this session.
	exitNode        bool
	exitNodeChecked bool
	gatewayExits    bool
	exitSync        exitSync
	exitWithdrawn   bool

	// hs is the gateway-handshake watchdog (handshake.go).
	hs handshakeWatch
}

type session struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// New creates a daemon.
func New(opt Options, log *slog.Logger, deps Deps) *Daemon {
	if opt.StateDir == "" {
		opt.StateDir = opt.Instance.StateDir()
	}
	if opt.Socket == "" {
		opt.Socket = opt.Instance.Socket()
	}
	if opt.SocketGroup == "" {
		opt.SocketGroup = "warrener"
	}
	if opt.StatusInterval == 0 {
		opt.StatusInterval = 30 * time.Second
		if opt.Gateway {
			opt.StatusInterval = 15 * time.Second
		}
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	fwd := &router.Forwarding{Sys: deps.Sysctl}
	d := &Daemon{
		opt:      opt,
		log:      log,
		store:    state.NewStore(opt.StateDir),
		deps:     deps,
		fwd:      fwd,
		router:   &router.Router{NFT: deps.NFT, Fwd: fwd, Table: opt.Instance.RouterTable()},
		compat:   &fwcompat.Manager{Run: deps.IPTables, Log: log, Comment: opt.Instance.Comment()},
		notifyCh: make(chan struct{}),
		reapply:  make(chan struct{}, 1),
		started:  deps.Now(),
	}
	fwd.KeepIf = d.otherInstancesUp
	return d
}

// iface is this instance's WireGuard interface. The agent decides it (contracts §4): the server's
// interface.name is the same "wrn0" for every installation and would collide on a shared host.
func (d *Daemon) iface() string { return d.opt.Instance.Interface() }

// otherInstancesUp reports whether another wrn instance has a tunnel up on this host.
func (d *Daemon) otherInstancesUp() bool {
	ts, err := d.deps.Host.Tunnels(d.iface())
	if err != nil {
		return true // unsure: rather leave forwarding on than cut another instance off
	}
	for _, t := range ts {
		if instance.IsWarrenerInterface(t.Name) {
			return true
		}
	}
	return false
}

// Run starts the daemon and blocks until ctx is cancelled. The tunnel is
// left up on exit (so a restart doesn't interrupt traffic) unless the
// session was stopped explicitly.
func (d *Daemon) Run(ctx context.Context) error {
	st, err := d.store.Load()
	if err != nil {
		return fmt.Errorf("load state: %w", err)
	}
	if d.opt.PrivateKeyFile != "" {
		b, err := os.ReadFile(d.opt.PrivateKeyFile)
		if err != nil {
			return fmt.Errorf("read private key: %w", err)
		}
		st.PrivateKey = strings.TrimSpace(string(b))
		if _, err := st.Key(); err != nil {
			return fmt.Errorf("parse private key: %w", err)
		}
	}
	if d.opt.Gateway {
		st.Mode = ipc.ModeGateway
	}
	d.mu.Lock()
	d.st = st
	d.mu.Unlock()
	if err := d.save(); err != nil {
		return err
	}
	d.log.Info("wrn daemon starting", "version", version.Version, "instance", d.opt.Instance.String(), "interface", d.iface(),
		"mode", d.mode(), "publicKey", st.PublicKey(),
		"netmapFile", d.opt.NetmapFile, "state", d.store.Path())

	srv, err := d.serveIPC()
	if err != nil {
		return err
	}
	defer srv.Close()

	if d.opt.Gateway && d.opt.NetmapFile == "" {
		if err := d.ensureGatewayEnrolled(ctx); err != nil {
			d.log.Error("gateway enrollment failed", "err", err)
			d.setFatal(err.Error())
		}
	}

	d.ctl.Lock()
	if d.canRun() {
		d.startSessionLocked()
	}
	d.ctl.Unlock()

	renewDone := make(chan struct{})
	go func() {
		defer close(renewDone)
		d.renewLoop(ctx)
	}()

	<-ctx.Done()
	<-renewDone
	d.ctl.Lock()
	d.stopSessionLocked(false)
	d.ctl.Unlock()
	if dns := d.deps.DNS; dns != nil {
		dns.Close()
	}
	d.log.Info("wrn daemon stopped")
	return nil
}

func (d *Daemon) mode() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.st == nil {
		return ""
	}
	if d.st.Mode == "" && d.opt.NetmapFile != "" {
		return ipc.ModeMachine
	}
	return d.st.Mode
}

// canRun reports whether there is something to connect.
func (d *Daemon) canRun() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.st.Down || d.rt.fatal != "" {
		return false
	}
	if d.opt.NetmapFile != "" {
		return true
	}
	return d.st.AgentToken != "" && d.st.ServerURL != "" && !d.st.Expired
}

func (d *Daemon) save() error {
	d.mu.Lock()
	cp := *d.st
	d.mu.Unlock()
	return d.store.Save(&cp)
}

func (d *Daemon) withState(fn func(st *state.State)) error {
	d.mu.Lock()
	fn(d.st)
	d.mu.Unlock()
	d.notify()
	return d.save()
}

func (d *Daemon) setFatal(msg string) {
	d.mu.Lock()
	d.rt.fatal = msg
	d.mu.Unlock()
	d.notify()
}

// requestReapply makes the running session apply the current map again (no-op without one).
func (d *Daemon) requestReapply() {
	select {
	case d.reapply <- struct{}{}:
	default:
	}
}

// notify wakes /v1/watch streams.
func (d *Daemon) notify() {
	d.mu.Lock()
	close(d.notifyCh)
	d.notifyCh = make(chan struct{})
	d.mu.Unlock()
}

func (d *Daemon) changes() <-chan struct{} {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.notifyCh
}

// startSessionLocked starts the netmap loop (ctl must be held).
func (d *Daemon) startSessionLocked() {
	if d.session != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &session{cancel: cancel, done: make(chan struct{})}
	d.mu.Lock()
	d.session = s
	d.mu.Unlock()
	go func() {
		defer close(s.done)
		d.runSession(ctx)
	}()
	d.notify()
}

// stopSessionLocked stops the loop; with teardown it also removes the
// interface and firewall state (ctl must be held).
func (d *Daemon) stopSessionLocked(teardown bool) {
	if s := d.session; s != nil {
		s.cancel()
		<-s.done
		d.mu.Lock()
		d.session = nil
		d.mu.Unlock()
	}
	if teardown {
		d.teardown(context.Background())
	}
	d.notify()
}

// restartSessionLocked restarts the loop with fresh state.
func (d *Daemon) restartSessionLocked() {
	d.stopSessionLocked(false)
	d.mu.Lock()
	d.rt.fatal = ""
	d.mu.Unlock()
	d.startSessionLocked()
}

// agent returns an agent API client using the peer/gateway token. The token is read per
// request, so a running poller picks up a token rotated by a session renewal.
func (d *Daemon) agent() *api.Agent {
	d.mu.Lock()
	defer d.mu.Unlock()
	return api.NewAgent(d.st.ServerURL, agentTokenSource{d})
}

type agentTokenSource struct{ d *Daemon }

func (a agentTokenSource) Token(context.Context) (string, error) {
	a.d.mu.Lock()
	defer a.d.mu.Unlock()
	return a.d.st.AgentToken, nil
}

// userToken returns a valid OAuth access token of the device user,
// refreshing (and persisting the rotated refresh token) when needed.
func (d *Daemon) userToken(ctx context.Context) (string, error) {
	d.tokMu.Lock()
	defer d.tokMu.Unlock()
	d.mu.Lock()
	tok := d.st.OAuth
	server, cid := d.st.ServerURL, d.st.OAuthClientID
	d.mu.Unlock()
	if tok == nil {
		return "", &ipcError{status: 401, code: ipc.CodeNeedsLogin, msg: "no user login; run `wrn up` or sign in with Warrener Desktop"}
	}
	if tok.Valid() {
		return tok.AccessToken, nil
	}
	if tok.RefreshToken == "" {
		return "", &ipcError{status: 401, code: ipc.CodeNeedsLogin, msg: "login expired"}
	}
	if cid == "" {
		cid = oauthclient.ClientCLI
	}
	nt, err := oauthclient.New(server, cid).Refresh(ctx, tok.RefreshToken)
	if err != nil {
		if oauthclient.IsCode(err, "invalid_grant") {
			_ = d.withState(func(st *state.State) { st.OAuth = nil })
			return "", &ipcError{status: 401, code: ipc.CodeNeedsLogin, msg: "login expired"}
		}
		return "", err
	}
	if err := d.withState(func(st *state.State) { st.OAuth = nt }); err != nil {
		return "", err
	}
	return nt.AccessToken, nil
}

type userTokenSource struct{ d *Daemon }

func (u userTokenSource) Token(ctx context.Context) (string, error) { return u.d.userToken(ctx) }

// ensureGatewayEnrolled enrolls the gateway on first start.
func (d *Daemon) ensureGatewayEnrolled(ctx context.Context) error {
	d.mu.Lock()
	enrolled := d.st.AgentToken != "" && d.st.GatewayID != ""
	server := d.opt.ServerURL
	if server == "" {
		server = d.st.ServerURL
	}
	pub := d.st.PublicKey()
	d.mu.Unlock()
	if enrolled && (d.opt.ServerURL == "" || d.opt.ServerURL == server) {
		return nil
	}
	if d.opt.EnrollKey == "" || server == "" {
		return errors.New("gateway is not enrolled: start with --server URL --key wgk_… (or WARRENER_SERVER / WARRENER_ENROLL_KEY)")
	}
	host, osName := sysInfo()
	name := d.opt.Name
	var resp *api.EnrollResponse
	err := retry(ctx, d.log, "enroll", func() error {
		var err error
		resp, err = api.NewAgent(server, nil).Enroll(ctx, api.EnrollRequest{
			EnrollmentKey: d.opt.EnrollKey, PublicKey: pub, Hostname: host, Name: name, OS: osName,
			Version: version.Version, Endpoint: d.opt.Endpoint, ListenPort: d.opt.ListenPort,
		})
		if s := api.StatusOf(err); s >= 400 && s < 500 {
			return permanent(err)
		}
		return err
	})
	if err != nil {
		return err
	}
	if resp.Kind != "" && resp.Kind != ipc.ModeGateway {
		return fmt.Errorf("enrollment key is for a %s, not a gateway", resp.Kind)
	}
	d.log.Info("gateway enrolled", "gatewayId", resp.GatewayID)
	return d.withState(func(st *state.State) {
		st.Mode = ipc.ModeGateway
		st.ServerURL = server
		st.GatewayID = resp.GatewayID
		st.AgentToken = resp.Token
		st.Endpoint = d.opt.Endpoint
		st.ListenPort = d.opt.ListenPort
		st.Down = false
		st.LastMap = nil
	})
}

// Status computes the current IPC status.
func (d *Daemon) Status() ipc.Status {
	d.mu.Lock()
	st := *d.st
	rt := d.rt
	running := d.session != nil
	d.mu.Unlock()

	s := ipc.Status{Mode: st.Mode, ServerURL: st.ServerURL, Version: version.Version,
		Instance: d.opt.Instance.String(), Interface: d.iface()}
	if s.Mode == "" && d.opt.NetmapFile != "" {
		s.Mode = ipc.ModeMachine
	}
	if st.ExpiresAt != nil {
		t := *st.ExpiresAt
		s.ExpiresAt = &t
	}
	s.AutoRenew = d.renewable(&st, &rt)
	s.RouteAll = st.RouteAll
	s.ExitProfile = st.ExitProfile
	s.RouteAllAllowed = routeAllAllowed(rt.peerMap, st.ExitProfile)
	s.RouteAllActive = rt.fullTunnel && running
	if pm := rt.peerMap; pm != nil {
		s.InternetAllowed = pm.Internet
		for _, p := range pm.ExitProfiles {
			s.ExitProfiles = append(s.ExitProfiles, ipc.ExitProfile{ID: p.ID, Name: p.Name, Description: p.Description})
		}
	}
	s.ExitNode = d.exitNodeStatus(&st, rt.peerMap, &rt)
	if st.PeerID != "" || rt.peerMap != nil {
		p := &ipc.PeerInfo{ID: st.PeerID, Name: st.Name, IPv4: st.IPv4, IPv6: st.IPv6}
		if pm := rt.peerMap; pm != nil {
			if p.ID == "" {
				p.ID = pm.Peer.ID
			}
			if pm.Peer.Name != "" {
				p.Name = pm.Peer.Name
			}
			p.DNSName = pm.Peer.DNSName
			for _, a := range pm.Interface.Addresses {
				if pfx, err := netmap.ParsePrefix(a); err == nil {
					if pfx.Addr().Is4() && p.IPv4 == "" {
						p.IPv4 = pfx.Addr().String()
					} else if pfx.Addr().Is6() && p.IPv6 == "" {
						p.IPv6 = pfx.Addr().String()
					}
				}
			}
		}
		s.Peer = p
	}
	if st.NetworkID != "" || (rt.peerMap != nil && rt.peerMap.Peer.NetworkID != "") {
		id := st.NetworkID
		if id == "" {
			id = rt.peerMap.Peer.NetworkID
		}
		s.Network = &ipc.NetworkRef{ID: id, Name: networkName(st, rt.peerMap)}
	}
	if rt.gwMap != nil && s.Mode == ipc.ModeGateway {
		s.Peer = &ipc.PeerInfo{ID: rt.gwMap.Gateway.ID, Name: rt.gwMap.Gateway.Name}
	}

	var handshake *time.Time
	if pm := rt.peerMap; pm != nil && pm.Gateway != nil && running {
		gi := &ipc.GatewayInfo{Endpoint: pm.Gateway.Endpoint}
		if stats, err := d.peerStats(pm); err == nil && stats != nil {
			if !stats.LastHandshakeTime.IsZero() {
				t := stats.LastHandshakeTime.UTC()
				gi.LastHandshake = &t
				handshake = &t
			}
			gi.RxBytes, gi.TxBytes = stats.ReceiveBytes, stats.TransmitBytes
		}
		s.Gateway = gi
	}

	now := d.deps.Now()
	switch {
	case s.Mode == "" && d.opt.NetmapFile == "":
		s.State = ipc.StateUnconfigured
	case rt.fatal != "":
		s.State, s.Error = ipc.StateError, rt.fatal
	case st.Mode == ipc.ModeDevice && (st.Expired || (st.ExpiresAt != nil && !st.ExpiresAt.After(now))):
		s.State = ipc.StateExpired
	case st.Mode == ipc.ModeDevice && st.AgentToken == "":
		s.State = ipc.StateLoggedOut
	case st.AgentToken == "" && d.opt.NetmapFile == "":
		s.State = ipc.StateUnconfigured
	case !running:
		s.State = ipc.StateDisconnected
	case rt.applied == nil:
		s.State = ipc.StateConnecting
		s.Error = rt.lastErr
	case rt.applyErr == errNoGateway.Error():
		s.State, s.Error = ipc.StateConnecting, rt.applyErr
	case rt.applyErr != "":
		s.State, s.Error = ipc.StateError, rt.applyErr
	case s.Mode == ipc.ModeGateway:
		s.State = ipc.StateConnected
	case handshake != nil && now.Sub(*handshake) < 180*time.Second:
		s.State = ipc.StateConnected
	default:
		s.State = ipc.StateConnecting
	}
	if s.Error == "" && s.State == ipc.StateConnecting {
		s.Error = handshakeError(rt.hs, now)
	}
	if s.Error == "" && rt.lastErr != "" && s.State != ipc.StateConnected {
		s.Error = rt.lastErr
	}
	if s.Error == "" && rt.renewErr != "" && s.State == ipc.StateExpired && s.AutoRenew {
		s.Error = "renewing the session failed, retrying: " + rt.renewErr
	}
	return s
}

func networkName(st state.State, pm *netmap.PeerMap) string {
	if st.NetworkName != "" {
		return st.NetworkName
	}
	if pm != nil && pm.Peer.DNSName != "" {
		// <peer>.<zone>; the zone's first label is the network slug by default.
		parts := strings.Split(pm.Peer.DNSName, ".")
		if len(parts) > 1 {
			return parts[1]
		}
	}
	return ""
}

// statusJSON is used to detect changes for /v1/watch.
func statusJSON(s ipc.Status) string {
	b, _ := json.Marshal(s)
	return string(b)
}
