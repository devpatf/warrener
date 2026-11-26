package wg_test

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/internal/wg/wgtest"
)

func pfx(ss ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(ss))
	for i, s := range ss {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}

func key(t *testing.T) wgtypes.Key {
	t.Helper()
	k, err := wgtypes.GeneratePrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestDiff(t *testing.T) {
	cur := pfx("100.64.0.1/16", "fe80::1/64", "10.0.0.1/24")
	want := pfx("100.64.0.1/16", "fd00::1/56", "fd00::1/56")
	add, del := wg.Diff(cur, want)
	if !slices.Equal(add, pfx("fd00::1/56")) {
		t.Errorf("add = %v", add)
	}
	if !slices.Equal(del, pfx("10.0.0.1/24")) { // link-local kept
		t.Errorf("del = %v", del)
	}
}

func TestFilterLocalOverlap(t *testing.T) {
	allowed := pfx("100.64.0.1/32", "192.168.1.0/24", "192.168.0.0/16", "10.9.0.0/24", "fd3a::/56")
	local := pfx("192.168.1.0/24", "fd3a:0:0:1::/64")
	keep, skipped := wg.FilterLocalOverlap(allowed, local)
	if !slices.Equal(keep, pfx("100.64.0.1/32", "10.9.0.0/24")) {
		t.Errorf("keep = %v", keep)
	}
	if !slices.Equal(skipped, pfx("192.168.1.0/24", "192.168.0.0/16", "fd3a::/56")) {
		t.Errorf("skipped = %v", skipped)
	}
}

func TestRoutesOutsideAddresses(t *testing.T) {
	addrs := pfx("100.64.0.1/16", "fd3a:12:34:100::1/56", "100.65.0.1/32")
	routes := wg.RoutesOutsideAddresses(pfx("100.64.1.7/32", "192.168.1.0/24", "fd3a:12:34:100::7/128", "100.65.0.9/32", "192.168.1.0/24"), addrs)
	// 100.65.0.1/32 is a host address and does not cover 100.65.0.9.
	want := pfx("100.65.0.9/32", "192.168.1.0/24")
	if !slices.Equal(routes, want) {
		t.Errorf("routes = %v, want %v", routes, want)
	}
}

func TestPlanPeers(t *testing.T) {
	a, b, c := key(t).PublicKey(), key(t).PublicKey(), key(t).PublicKey()
	ep := &net.UDPAddr{IP: net.ParseIP("192.0.2.1"), Port: 51820}
	cur := []wgtypes.Peer{
		{PublicKey: a, AllowedIPs: []net.IPNet{mustNet("100.64.1.7/32")}},
		{PublicKey: b, AllowedIPs: []net.IPNet{mustNet("100.64.1.8/32")}},
	}
	want := []wg.PeerSpec{
		{PublicKey: a, AllowedIPs: pfx("100.64.1.7/32")},                                            // unchanged
		{PublicKey: c, AllowedIPs: pfx("100.64.1.9/32"), Endpoint: ep, Keepalive: 25 * time.Second}, // new
	}
	got := wg.PlanPeers(cur, want)
	if len(got) != 2 {
		t.Fatalf("got %d changes: %+v", len(got), got)
	}
	if got[0].PublicKey != c || !got[0].ReplaceAllowedIPs || got[0].Endpoint != ep || *got[0].PersistentKeepaliveInterval != 25*time.Second {
		t.Errorf("add = %+v", got[0])
	}
	if got[1].PublicKey != b || !got[1].Remove {
		t.Errorf("remove = %+v", got[1])
	}

	// allowedIPs change → in-place update only.
	got = wg.PlanPeers(cur[:1], []wg.PeerSpec{{PublicKey: a, AllowedIPs: pfx("100.64.1.7/32", "192.168.1.0/24")}})
	if len(got) != 1 || !got[0].UpdateOnly || !got[0].ReplaceAllowedIPs || len(got[0].AllowedIPs) != 2 {
		t.Errorf("update = %+v", got)
	}
}

func mustNet(s string) net.IPNet {
	_, n, err := net.ParseCIDR(s)
	if err != nil {
		panic(err)
	}
	return *n
}

func TestApplyIdempotent(t *testing.T) {
	h := wgtest.New()
	priv := key(t)
	gw := key(t).PublicKey()
	spec := wg.Spec{
		Name: "wrn0", MTU: 1380, PrivateKey: priv,
		Addresses: pfx("100.64.1.7/32", "fd3a:12:34:100::7/128"),
		Routes:    pfx("100.64.0.1/32", "100.64.2.0/24"),
		Peers:     []wg.PeerSpec{{PublicKey: gw, AllowedIPs: pfx("100.64.0.1/32", "100.64.2.0/24"), Keepalive: 25 * time.Second}},
	}
	res, err := wg.Apply(h, spec)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Changed() || len(res.AddedAddrs) != 2 || len(res.AddedRoutes) != 2 {
		t.Errorf("first apply: %+v", res)
	}
	h.Reset()
	res, err = wg.Apply(h, spec)
	if err != nil {
		t.Fatal(err)
	}
	if res.Changed() || len(h.Calls) != 0 {
		t.Errorf("second apply changed things: %+v calls=%v", res, h.Calls)
	}

	// Remove a route and an address.
	spec.Routes = pfx("100.64.0.1/32")
	spec.Addresses = pfx("100.64.1.7/32")
	spec.Peers[0].AllowedIPs = pfx("100.64.0.1/32")
	h.Reset()
	res, err = wg.Apply(h, spec)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(res.RemovedRoutes, pfx("100.64.2.0/24")) || !slices.Equal(res.RemovedAddrs, pfx("fd3a:12:34:100::7/128")) || res.PeerChanges != 1 {
		t.Errorf("third apply: %+v", res)
	}
	p := h.Peer("wrn0", gw)
	if p == nil || len(p.AllowedIPs) != 1 {
		t.Errorf("peer = %+v", p)
	}
}

func TestApplyIPv6Disabled(t *testing.T) {
	spec := func() wg.Spec {
		return wg.Spec{
			Name: "wrn0", MTU: 1380, PrivateKey: key(t),
			Addresses: pfx("100.64.1.7/32", "fd3a:12:34:100::7/128"),
			Routes:    pfx("100.64.0.1/32", "fd3a:12:34:100::1/128", "100.64.2.0/24"),
			Peers:     []wg.PeerSpec{{PublicKey: key(t).PublicKey(), AllowedIPs: pfx("100.64.0.1/32", "fd3a:12:34:100::1/128", "100.64.2.0/24")}},
		}
	}
	for name, setup := range map[string]func(h *wgtest.Host){
		"probe":          func(h *wgtest.Host) { h.IPv6Off = true },    // disable_ipv6=1 seen up front
		"kernel refuses": func(h *wgtest.Host) { h.RefuseIPv6 = true }, // EACCES on the v6 address
	} {
		t.Run(name, func(t *testing.T) {
			h := wgtest.New()
			setup(h)
			s := spec()
			res, err := wg.Apply(h, s)
			if err != nil {
				t.Fatalf("apply failed: %v", err)
			}
			if !res.IPv4Only {
				t.Error("IPv4Only not reported")
			}
			l := h.Links["wrn0"]
			if !slices.Equal(l.Addrs, pfx("100.64.1.7/32")) {
				t.Errorf("addrs = %v", l.Addrs)
			}
			if !slices.Equal(l.Routes, pfx("100.64.0.1/32", "100.64.2.0/24")) {
				t.Errorf("routes = %v", l.Routes)
			}
			if p := l.Dev.Peers; len(p) != 1 || len(p[0].AllowedIPs) != 3 {
				t.Errorf("WireGuard allowedIPs should stay complete: %+v", p)
			}
			// Re-apply is clean and still IPv4-only.
			res, err = wg.Apply(h, s)
			if err != nil || !res.IPv4Only || len(res.AddedAddrs)+len(res.AddedRoutes) != 0 {
				t.Errorf("re-apply: %+v %v", res, err)
			}
		})
	}
}

func TestCheckOverlay(t *testing.T) {
	p := netip.MustParsePrefix
	tunnels := []wg.Tunnel{
		{Name: "wrn-work", Prefixes: []netip.Prefix{p("100.64.0.0/16"), p("10.20.0.0/16")}},
		{Name: "wg0", Prefixes: []netip.Prefix{p("10.59.0.0/24")}},
	}
	// New tunnel whose address lies in another tunnel's network: refused.
	c := wg.CheckOverlay([]netip.Prefix{p("100.64.2.5/32")}, []netip.Prefix{p("100.64.0.1/32")}, nil, nil, tunnels)
	if len(c.AddrConflicts) != 1 || c.AddrConflicts[0].Tunnel != "wrn-work" || c.Err() == nil {
		t.Fatalf("address conflict not detected: %+v", c)
	}
	if !errors.Is(c.Err(), wg.ErrOverlayConflict) || !strings.Contains(c.Err().Error(), "tunnel not brought up") {
		t.Fatalf("error: %v", c.Err())
	}
	// Disjoint addresses: only the overlapping routes are dropped.
	c = wg.CheckOverlay([]netip.Prefix{p("100.70.1.5/32")},
		[]netip.Prefix{p("100.70.0.1/32"), p("10.20.5.0/24"), p("10.59.0.7/32"), p("192.168.88.0/24")}, nil, nil, tunnels)
	if len(c.AddrConflicts) != 0 || len(c.RouteConflicts) != 2 {
		t.Fatalf("route conflicts: %+v", c)
	}
	if fmt.Sprint(c.Routes) != "[100.70.0.1/32 192.168.88.0/24]" {
		t.Fatalf("kept routes: %v", c.Routes)
	}
	if !strings.Contains(c.Err().Error(), "not routed") {
		t.Fatalf("error: %v", c.Err())
	}
	// First come, first served: what the interface already has is kept even if another tunnel shows up later.
	c = wg.CheckOverlay([]netip.Prefix{p("100.64.2.5/32")}, []netip.Prefix{p("100.64.0.1/32")},
		[]netip.Prefix{p("100.64.2.5/32")}, []netip.Prefix{p("100.64.0.1/32")}, tunnels)
	if c.Err() != nil || len(c.Routes) != 1 {
		t.Fatalf("existing prefixes must stay: %+v", c)
	}
	if c := wg.CheckOverlay([]netip.Prefix{p("100.70.1.5/32")}, nil, nil, nil, nil); c.Err() != nil {
		t.Fatal("no tunnels, no conflict")
	}
}
