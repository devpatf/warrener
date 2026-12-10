package daemon

import (
	"context"
	"strings"
	"testing"

	"github.com/devpatf/warrener/go/pkg/netmap"
)

func TestRouteAllPlan(t *testing.T) {
	m := &netmap.PeerMap{Internet: true, ExitProfiles: []netmap.ExitProfileRef{{ID: "web", Name: "web"}}}
	cases := []struct {
		routeAll    bool
		profile     string
		mapSel      string
		full        bool
		target      string
		description string
	}{
		{true, "", "", true, "", "gateway uplink"},
		{false, "web", "", false, "", "off: no selection"},
		{true, "web", "", false, "web", "switching: the gateway does not steer yet"},
		{true, "web", "web", true, "web", "steered"},
		{true, "gone", "", false, "gone", "profile not offered"},
	}
	for _, c := range cases {
		m.ExitProfile = c.mapSel
		full, target := routeAllPlan(m, c.routeAll, c.profile)
		if full != c.full || target != c.target {
			t.Errorf("%s: full=%v target=%q", c.description, full, target)
		}
	}
	m.Internet = false
	if full, _ := routeAllPlan(m, true, ""); full {
		t.Error("gateway uplink without internet: true")
	}
	m.ExitProfile = "web"
	if full, _ := routeAllPlan(m, true, "web"); !full {
		t.Error("a profile does not need internet: true")
	}
}

func TestApplyPeerExitProfileFullTunnel(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, Options{})
	m := peerMap(t)
	m.ExitProfiles = []netmap.ExitProfileRef{{ID: "web", Name: "web"}}
	m.ExitProfile = "web" // the server already has this selection: no PUT
	r.d.st.RouteAll, r.d.st.ExitProfile = true, "web"
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	if !r.host.FullTunnel["wrn0"].On {
		t.Fatal("full tunnel off although the gateway steers this peer")
	}
	r.d.rt.peerMap = m
	s := r.d.Status()
	if !s.RouteAllAllowed || s.InternetAllowed || !r.d.rt.fullTunnel || len(s.ExitProfiles) != 1 || s.ExitProfile != "web" {
		t.Errorf("status = %+v", s)
	}
}

func exitPeerMap(t *testing.T) *netmap.PeerMap {
	m := peerMap(t)
	m.Routes = nil
	m.Exit = &netmap.PeerExit{Status: "approved", Remote: "100.64.0.1", MTU: 1356,
		Local4: "169.254.83.8", Peer4: "169.254.83.7", Local6: "fdc8:1f7e:2bd4:83::8", Peer6: "fdc8:1f7e:2bd4:83::7"}
	return m
}

func TestApplyPeerExitNode(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, Options{})
	exitDNS := &fakeDNS{}
	r.d.deps.ExitDNS = exitDNS
	r.d.st.AdvertiseExit, r.d.st.ExitEgress = true, "vpn0"
	r.host.Egress = map[string]bool{"vpn0": true}

	// Pending: nothing on the host yet.
	m := exitPeerMap(t)
	m.Exit = &netmap.PeerExit{Status: "pending"}
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	if len(r.host.ExitNodes) != 0 || strings.Contains(r.nft.last(), "warrener_exitnode {") {
		t.Fatal("exit node set up before approval")
	}

	// Approved: GRE link towards the gateway, table, forwarding, DNS forwarder on the transfer addresses.
	m = exitPeerMap(t)
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	r.d.rt.peerMap = m
	l, ok := r.host.ExitNodes["wrxe0"]
	if !ok || l.Local.String() != "100.64.1.7" || l.Remote.String() != "100.64.0.1" || l.MTU != 1356 ||
		l.Addr4.String() != "169.254.83.8" || l.Peer6.String() != "fdc8:1f7e:2bd4:83::7" {
		t.Fatalf("exit link = %+v", l)
	}
	if !strings.Contains(r.nft.last(), `iifname "wrxe0" oifname "vpn" accept`) && !strings.Contains(r.nft.last(), `iifname "wrxe0" oifname "vpn0" accept`) {
		t.Errorf("exit node table = %s", r.nft.last())
	}
	if r.sys.m["net.ipv4.ip_forward"] != "1" || r.sys.m["net.ipv6.conf.all.forwarding"] != "1" {
		t.Errorf("forwarding = %v", r.sys.m)
	}
	if exitDNS.cfg == nil || strings.Join(exitDNS.cfg.Listen, ",") != "169.254.83.8,fdc8:1f7e:2bd4:83::8" {
		t.Errorf("exit DNS = %+v", exitDNS.cfg)
	}
	s := r.d.Status()
	if s.ExitNode == nil || s.ExitNode.Status != "approved" || s.ExitNode.EgressUp == nil || !*s.ExitNode.EgressUp {
		t.Errorf("status exit node = %+v", s.ExitNode)
	}

	// Disabled: everything goes again.
	m = exitPeerMap(t)
	m.Exit = &netmap.PeerExit{Status: "disabled"}
	if err := r.d.applyPeer(ctx, m); err != nil {
		t.Fatal(err)
	}
	if len(r.host.ExitNodes) != 0 || !strings.Contains(r.nft.last(), "delete table inet warrener_exitnode") {
		t.Errorf("exit node left behind: %v / %s", r.host.ExitNodes, r.nft.last())
	}
}

func TestTeardownRemovesExitNode(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, Options{})
	r.d.st.AdvertiseExit = true
	if err := r.d.applyPeer(ctx, exitPeerMap(t)); err != nil {
		t.Fatal(err)
	}
	r.d.teardown(ctx)
	if len(r.host.ExitNodes) != 0 {
		t.Error("teardown kept the exit node")
	}
}

func gatewayExitsMap(t *testing.T, r *rig) *netmap.GatewayMap {
	m, _ := gatewayMap(t, r.now)
	m.Exits = &netmap.GatewayExits{
		Nodes: []netmap.ExitNode{{ID: "x1", Name: "cobalt", Slot: 3, Local: "100.64.0.1", Remote: "100.64.1.7", MTU: 1356,
			Local4: "169.254.83.7", Peer4: "169.254.83.8", Local6: "fdc8:1f7e:2bd4:83::7", Peer6: "fdc8:1f7e:2bd4:83::8"}},
		Internet4: []string{"0.0.0.0/5"}, Internet6: []string{"2000::/3"},
		Profiles: []netmap.ExitSteer{{ID: "web", Name: "web", Src4: []string{"100.64.1.8/32"},
			Rules: []netmap.ExitRule{{Services: []netmap.Service{{Protocol: "tcp", Ports: "443"}}, Exit: "x1"}}}},
	}
	return m
}

func TestApplyGatewayExits(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, Options{Gateway: true})
	if err := r.d.applyGateway(ctx, gatewayExitsMap(t, r)); err != nil {
		t.Fatal(err)
	}
	if len(r.host.GatewayExits) != 1 {
		t.Fatalf("gateway exits = %+v", r.host.GatewayExits)
	}
	l := r.host.GatewayExits[0]
	if l.Name != "wrx3" || l.Slot != 3 || l.Remote.String() != "100.64.1.7" || l.Peer4.String() != "169.254.83.8" {
		t.Errorf("link = %+v", l)
	}
	if r.sys.m[srcValidMark] != "1" {
		t.Error("src_valid_mark not set")
	}
	var script string
	for _, s := range r.nft.scripts {
		if strings.Contains(s, "table inet warrener {") {
			script = s
		}
	}
	if !strings.Contains(script, "chain steer") || !strings.Contains(script, "meta mark set 0x57580003") {
		t.Errorf("gateway nft without steering:\n%s", script)
	}

	// No exits any more: the links go.
	m, _ := gatewayMap(t, r.now)
	if err := r.d.applyGateway(ctx, m); err != nil {
		t.Fatal(err)
	}
	if len(r.host.GatewayExits) != 0 {
		t.Error("exit links left behind")
	}
}

