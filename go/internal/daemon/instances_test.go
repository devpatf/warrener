package daemon

import (
	"context"
	"errors"
	"net/netip"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devpatf/warrener/go/internal/fwcompat"
	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

// sibling starts another daemon (instance name) on the same fake host, nft and sysctls as r.
func (r *rig) sibling(t *testing.T, name string) *Daemon {
	t.Helper()
	in, err := instance.Parse(name)
	if err != nil {
		t.Fatal(err)
	}
	d := New(Options{Instance: in, StateDir: t.TempDir(), Socket: filepath.Join(t.TempDir(), "wrn.sock")}, quietLog(),
		Deps{Host: r.host, NFT: r.nft, Sysctl: r.sys, DNS: r.dns, Now: func() time.Time { return r.now }})
	st, err := d.store.Load()
	if err != nil {
		t.Fatal(err)
	}
	d.st = st
	return d
}

// otherNet is a PeerMap of a second installation (100.70.0.0/16) — no overlap with peerMap.
func otherNet(t *testing.T) *netmap.PeerMap {
	m := peerMap(t)
	m.Interface.Addresses = []string{"100.70.1.5/32"}
	m.Gateway.AllowedIPs = []string{"100.70.0.1/32", "100.70.3.0/24"}
	m.Routes = nil
	return m
}

func TestInstancesSideBySide(t *testing.T) {
	r := newRig(t, Options{})
	ctx := context.Background()
	work := r.sibling(t, "work")
	if err := r.d.applyPeer(ctx, peerMap(t)); err != nil {
		t.Fatal(err)
	}
	// The server says "wrn0" for every installation; the named instance uses its own interface.
	if err := work.applyPeer(ctx, otherNet(t)); err != nil {
		t.Fatal(err)
	}
	if r.host.Links["wrn0"] == nil || r.host.Links["wrn-work"] == nil {
		t.Fatalf("links = %v", keys(r.host.Links))
	}
	if got := r.host.Links["wrn-work"].Routes; !slices.ContainsFunc(got, func(p netip.Prefix) bool { return p.String() == "100.70.3.0/24" }) {
		t.Fatalf("wrn-work routes = %v", got)
	}
	if s := work.Status(); s.Instance != "work" || s.Interface != "wrn-work" {
		t.Fatalf("status = %+v", s)
	}
	// Tearing one instance down leaves the other alone.
	work.teardown(ctx)
	if r.host.Links["wrn-work"] != nil || r.host.Links["wrn0"] == nil || len(r.host.Links["wrn0"].Routes) == 0 {
		t.Fatalf("after teardown: %v", keys(r.host.Links))
	}
}

func TestInstanceOverlayConflicts(t *testing.T) {
	r := newRig(t, Options{})
	ctx := context.Background()
	if err := r.d.applyPeer(ctx, peerMap(t)); err != nil {
		t.Fatal(err)
	}
	before := slices.Clone(r.host.Links["wrn0"].Routes)

	// Same address range as the running default instance (two installations both on 100.64.0.0/16):
	// the late one stays down, the running one keeps everything.
	clash := r.sibling(t, "clash")
	m := peerMap(t)
	m.Interface.Addresses = []string{"100.64.0.1/32"} // what wrn0 already routes
	err := clash.applyPeer(ctx, m)
	if !errors.Is(err, wg.ErrOverlayConflict) || !strings.Contains(err.Error(), "wrn0") {
		t.Fatalf("err = %v", err)
	}
	if r.host.Links["wrn-clash"] != nil {
		t.Fatal("conflicting instance must not create its interface")
	}
	if !slices.Equal(r.host.Links["wrn0"].Routes, before) {
		t.Fatalf("running instance changed: %v → %v", before, r.host.Links["wrn0"].Routes)
	}
	// First come, first served: re-applying the running instance does not give way.
	if err := r.d.applyPeer(ctx, peerMap(t)); err != nil {
		t.Fatalf("running instance re-apply: %v", err)
	}

	// Disjoint addresses but one overlapping route: the tunnel comes up without that route, and says so.
	part := r.sibling(t, "part")
	pm := otherNet(t)
	pm.Gateway.AllowedIPs = append(pm.Gateway.AllowedIPs, "100.64.2.0/24")
	err = part.applyPeer(ctx, pm)
	if !errors.Is(err, wg.ErrOverlayConflict) || !strings.Contains(err.Error(), "not routed") {
		t.Fatalf("err = %v", err)
	}
	l := r.host.Links["wrn-part"]
	if l == nil || len(l.Routes) != 2 || slices.ContainsFunc(l.Routes, func(p netip.Prefix) bool { return p.String() == "100.64.2.0/24" }) {
		t.Fatalf("wrn-part = %+v", l)
	}

	// A foreign wg-quick tunnel counts too.
	r.host.Foreign = []wg.Tunnel{{Name: "wg0", Prefixes: parsePfx("100.80.0.0/24")}}
	q := r.sibling(t, "q")
	qm := otherNet(t)
	qm.Interface.Addresses = []string{"100.80.0.5/32"}
	if err := q.applyPeer(ctx, qm); !errors.Is(err, wg.ErrOverlayConflict) || !strings.Contains(err.Error(), "wg0") {
		t.Fatalf("wg-quick conflict: %v", err)
	}
}

func TestInstanceTablesAndForwarding(t *testing.T) {
	r := newRig(t, Options{})
	ctx := context.Background()
	// Default instance is a subnet router (enables forwarding, sysctl was 0).
	if err := r.d.applyPeer(ctx, peerMap(t)); err != nil {
		t.Fatal(err)
	}
	if r.sys.m["net.ipv4.ip_forward"] != "1" || !strings.Contains(r.nft.last(), "table inet warrener_router {") {
		t.Fatalf("router: sysctl=%v nft=%s", r.sys.m, r.nft.last())
	}
	// A named gateway instance uses its own nftables table.
	gw := r.sibling(t, "hub")
	gw.opt.Gateway = true
	gm, _ := gatewayMap(t, r.now)
	gm.Interface.Addresses = []string{"100.90.0.1/16"}
	gm.Peers = gm.Peers[:1]
	gm.Peers[0].AllowedIPs = []string{"100.90.1.7/32"}
	gm.DNS = nil
	if err := gw.applyGateway(ctx, gm); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.nft.last(), "table inet warrener_hub {") || strings.Contains(r.nft.last(), "table inet warrener {") {
		t.Fatalf("gateway table: %s", r.nft.last())
	}
	// The router instance goes away: forwarding stays on, the hub still needs it.
	r.d.teardown(ctx)
	if r.sys.m["net.ipv4.ip_forward"] != "1" {
		t.Fatal("teardown of one instance turned forwarding off for the other")
	}
	if !slices.Contains(r.nft.scripts, "table inet warrener_router\ndelete table inet warrener_router\n") ||
		slices.Contains(r.nft.scripts, "table inet warrener_hub\ndelete table inet warrener_hub\n") {
		t.Fatalf("teardown touched the wrong table: %q", r.nft.scripts)
	}
	gw.teardown(ctx)
	if !slices.Contains(r.nft.scripts, "table inet warrener_hub\ndelete table inet warrener_hub\n") {
		t.Fatal("hub table not removed")
	}
}

func TestInstanceIptablesComment(t *testing.T) {
	var calls []string
	run := fakeIPT(func(args []string) { calls = append(calls, strings.Join(args, " ")) })
	m := &fwcompat.Manager{Run: run, Log: quietLog(), Comment: "warrener:work"}
	if err := m.Ensure(context.Background(), fwcompat.GatewayRules("wrn-work")); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(calls, "\n")
	if !strings.Contains(joined, "--comment warrener:work") || strings.Contains(joined, "--comment warrener ") {
		t.Fatalf("calls:\n%s", joined)
	}
}

func keys[V any](m map[string]V) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

// fakeIPT is an iptables whose FORWARD chain drops by default and that has none of our rules yet.
type fakeIPT func(args []string)

func (f fakeIPT) Run(_ context.Context, _ string, args ...string) (string, error) {
	f(args)
	switch {
	case slices.Contains(args, "-S") && slices.Contains(args, "FORWARD"):
		return "-P FORWARD DROP", nil
	case slices.Contains(args, "-S"), slices.Contains(args, "-C"):
		return "", errors.New("no such chain/rule")
	}
	return "", nil
}

func TestOverlayConflictHealsQuickly(t *testing.T) {
	r := newRig(t, Options{})
	ctx := context.Background()
	if err := r.d.applyPeer(ctx, peerMap(t)); err != nil {
		t.Fatal(err)
	}
	clash := r.sibling(t, "clash")
	m := peerMap(t)
	m.Interface.Addresses = []string{"100.64.0.1/32"}
	m.Routes = nil
	clash.applyEnvelope(ctx, mustEnv(t, netmap.KindPeer, m))
	if !strings.Contains(clash.rt.applyErr, "overlay conflict") || r.host.Links["wrn-clash"] != nil {
		t.Fatalf("applyErr=%q", clash.rt.applyErr)
	}
	clash.retryFailedApply(ctx, r.now)
	if got := clash.rt.applyRetryAt.Sub(r.now); got != overlayRetry {
		t.Fatalf("next check in %v, want %v", got, overlayRetry)
	}
	// The other tunnel goes away; the next check (10 s later, not minutes) brings this one up.
	r.d.teardown(ctx)
	clash.retryFailedApply(ctx, r.now.Add(overlayRetry))
	if clash.rt.applyErr != "" || r.host.Links["wrn-clash"] == nil {
		t.Fatalf("not healed: err=%q links=%v", clash.rt.applyErr, keys(r.host.Links))
	}
}
