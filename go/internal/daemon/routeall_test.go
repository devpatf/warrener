package daemon

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/devpatf/warrener/go/internal/resolved"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

type fakeSplitDNS struct{ last resolved.Config }

func (f *fakeSplitDNS) Apply(_ context.Context, _ string, c resolved.Config) error { f.last = c; return nil }
func (f *fakeSplitDNS) Revert(context.Context, string) error                    { f.last = resolved.Config{}; return nil }

func peerAllowed(r *rig) []string {
	var out []string
	for _, n := range r.host.Links["wrn0"].Dev.Peers[0].AllowedIPs {
		out = append(out, n.String())
	}
	slices.Sort(out)
	return out
}

func TestApplyPeerRouteAll(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, Options{})
	dns := &fakeSplitDNS{}
	r.d.deps.Resolved = dns
	m := peerMap(t)
	m.DNS = &netmap.PeerDNS{Servers: []string{"100.64.0.1"}, SearchDomains: []string{"home.warrener.internal"}}
	r.d.st.RouteAll = true

	// Wanted, but no policy allows it: split tunnel.
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	if got := peerAllowed(r); len(got) != 4 {
		t.Errorf("split: peer allowedIPs = %v", got)
	}
	if r.host.FullTunnel["wrn0"].On || dns.last.Default {
		t.Error("full tunnel without internet: true")
	}

	// Allowed: everything through the gateway, endpoint and IPv6 passed on, nft exit table, src_valid_mark, DNS default.
	m.Internet = true
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	if got := peerAllowed(r); !slices.Equal(got, []string{"0.0.0.0/0", "::/0"}) {
		t.Errorf("full: peer allowedIPs = %v", got)
	}
	ft := r.host.FullTunnel["wrn0"]
	if !ft.On || ft.Endpoint.String() != "127.0.0.1" || !ft.IPv6 {
		t.Errorf("full tunnel = %+v", ft)
	}
	if n := len(r.host.Links["wrn0"].Routes); n != 4 {
		t.Errorf("Linux keeps only the overlay routes in main: %d", n)
	}
	var exit string
	for _, s := range r.nft.scripts {
		if strings.Contains(s, "table inet warrener_exit {") {
			exit = s
		}
	}
	if exit == "" || !strings.Contains(exit, "ip daddr 100.64.1.7 fib saddr type != local drop") {
		t.Errorf("exit table = %q", exit)
	}
	if r.sys.m[srcValidMark] != "1" {
		t.Error("src_valid_mark not set")
	}
	if !dns.last.Default {
		t.Error("DNS must take every name")
	}
	r.d.session = &session{}
	r.d.rt.peerMap = m
	if s := r.d.Status(); !s.RouteAll || !s.RouteAllAllowed || !s.RouteAllActive {
		t.Errorf("status = %+v", s)
	}
	r.d.session = nil

	// Off again: back to split, exit table gone.
	r.d.st.RouteAll = false
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	if _, on := r.host.FullTunnel["wrn0"]; on || len(peerAllowed(r)) != 4 || dns.last.Default {
		t.Errorf("off: fulltunnel=%v allowed=%v dns=%+v", r.host.FullTunnel, peerAllowed(r), dns.last)
	}
	if r.d.rt.exitTable || !slices.Contains(r.nft.scripts, "table inet warrener_exit\ndelete table inet warrener_exit\n") {
		t.Error("exit table not deleted")
	}

	// Teardown while on removes the full tunnel too.
	r.d.st.RouteAll = true
	_ = r.d.applyPeer(ctx, m)
	r.d.rt.peerMap = m
	r.d.teardown(ctx)
	if _, on := r.host.FullTunnel["wrn0"]; on {
		t.Error("teardown left the full tunnel on")
	}
}

func TestApplyPeerRouteAllHalfRoutesBypassFilters(t *testing.T) {
	r := newRig(t, Options{})
	r.host.HalfRoutes = true // macOS style
	r.host.Local = parsePfx("192.168.88.0/24")
	m := peerMap(t)
	m.Internet = true
	r.d.st.RouteAll = true
	if err := r.d.applyPeer(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	var routes []string
	for _, p := range r.host.Links["wrn0"].Routes {
		routes = append(routes, p.String())
	}
	for _, want := range []string{"0.0.0.0/1", "128.0.0.0/1", "::/1", "8000::/1"} {
		if !slices.Contains(routes, want) {
			t.Errorf("routes %v lack %s", routes, want)
		}
	}
	if slices.Contains(routes, "192.168.88.0/24") {
		t.Error("local overlap filter must still apply to the overlay routes")
	}
}

func TestRouteAllIPC(t *testing.T) {
	ctx := context.Background()
	gw := newRig(t, Options{Gateway: true})
	var ie *ipcError
	if err := gw.d.routeAll(ctx, []byte(`{"enabled":true}`)); !errors.As(err, &ie) || ie.code != ipc.CodeWrongMode {
		t.Errorf("gateway: %v", err)
	}

	r := newRig(t, Options{})
	r.d.st.Mode = ipc.ModeDevice
	if err := r.d.routeAll(ctx, []byte(`{"enabled":true}`)); err != nil {
		t.Fatal(err)
	}
	if !r.d.st.RouteAll {
		t.Error("choice not stored")
	}
	select {
	case <-r.d.reapply:
	default:
		t.Error("no re-apply requested")
	}
	st, err := r.d.store.Load()
	if err != nil || !st.RouteAll {
		t.Errorf("not persisted: %v %+v", err, st)
	}
}
