package router

import (
	"context"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devpatf/warrener/go/internal/nft"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

type sys map[string]string

func (s sys) Get(k string) (string, error) { return s[k], nil }
func (s sys) Set(k, v string) error        { s[k] = v; return nil }

type runner struct{ scripts []string }

func (r *runner) Apply(_ context.Context, s string) error {
	r.scripts = append(r.scripts, s)
	return nil
}
func (r *runner) ListTableJSON(context.Context, string) ([]byte, error) { return nil, nil }

func TestForwardingRestore(t *testing.T) {
	s := sys{IPv4Forward: "0", IPv6Forward: "1"}
	f := &Forwarding{Sys: s}
	if err := f.Enable(true, true); err != nil {
		t.Fatal(err)
	}
	if s[IPv4Forward] != "1" || s[IPv6Forward] != "1" {
		t.Errorf("enable: %v", s)
	}
	if err := f.Restore(); err != nil {
		t.Fatal(err)
	}
	if s[IPv4Forward] != "0" || s[IPv6Forward] != "1" {
		t.Errorf("restore: %v", s)
	}
}

func TestRouterApply(t *testing.T) {
	s := sys{IPv4Forward: "0", IPv6Forward: "0"}
	r := &runner{}
	rt := &Router{NFT: r, Fwd: &Forwarding{Sys: s}}
	ctx := context.Background()
	if err := rt.Apply(ctx, "wrn0", nil); err != nil || len(r.scripts) != 0 {
		t.Fatalf("no routes must not call nft: %v %v", err, r.scripts)
	}
	m := &netmap.PeerMap{Routes: &netmap.PeerRoutes{Advertise: []netmap.AdvertisedRoute{
		{CIDR: "192.168.1.0/24", Mode: "masquerade", Status: "approved"},
		{CIDR: "192.168.2.0/24", Status: "rejected"},
	}}}
	routes := Approved(m)
	if len(routes) != 1 || routes[0].CIDR != netip.MustParsePrefix("192.168.1.0/24") {
		t.Fatalf("approved = %v", routes)
	}
	_ = rt.Apply(ctx, "wrn0", routes)
	_ = rt.Apply(ctx, "wrn0", routes)
	if len(r.scripts) != 1 || !strings.Contains(r.scripts[0], "masquerade") || s[IPv4Forward] != "1" || s[IPv6Forward] != "0" {
		t.Errorf("apply: %v %v", r.scripts, s)
	}
	_ = rt.Apply(ctx, "wrn0", nil)
	if len(r.scripts) != 2 || r.scripts[1] != nft.RenderDelete(nft.RouterTable) || s[IPv4Forward] != "0" {
		t.Errorf("remove: %v %v", r.scripts, s)
	}
}

func TestForwardingWithoutIPv6Kernel(t *testing.T) {
	dir := t.TempDir() // /proc/sys without net/ipv6 (kernel booted with ipv6.disable=1)
	p := ProcSysctl{Root: dir}
	if err := os.MkdirAll(filepath.Join(dir, "net/ipv4"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "net/ipv4/ip_forward"), []byte("0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f := &Forwarding{Sys: p}
	if err := f.Enable(true, true); err != nil {
		t.Fatalf("enable: %v", err)
	}
	if v, _ := p.Get(IPv4Forward); v != "1" {
		t.Errorf("ip_forward = %q", v)
	}
}
