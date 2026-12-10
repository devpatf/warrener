package nft

import (
	"context"
	"flag"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devpatf/warrener/go/pkg/netmap"
)

var update = flag.Bool("update", false, "rewrite golden files")

func golden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	if *update {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run with -update)", err)
	}
	if string(want) != got {
		t.Errorf("%s mismatch\n--- got ---\n%s\n--- want ---\n%s", name, got, want)
	}
}

func sampleRules() []netmap.Rule {
	return []netmap.Rule{
		{PolicyID: "3f0e8a1c-1111-4c2b-9d1e-aaaaaaaaaaaa", Name: "admins-ssh",
			Src4: []string{"100.64.1.0/24", "100.64.1.5/32"}, Src6: []string{"fd3a:12:34:101::/64"},
			Dst4: []string{"100.64.2.11/32", "100.64.2.10/32"}, Dst6: []string{"fd3a:12:34:102::a/128"},
			Services: []netmap.Service{{Protocol: "tcp", Ports: "22"}}},
		{PolicyID: "7a2b0000-2222-4c2b-9d1e-bbbbbbbbbbbb", Name: "monitoring",
			Src4: []string{"100.64.3.0/24"}, Dst4: []string{"100.64.2.0/24"},
			Services: []netmap.Service{{Protocol: "tcp", Ports: "9100,9115-9116"}, {Protocol: "icmp"}}},
		{PolicyID: "9c3d0000-3333-4c2b-9d1e-cccccccccccc", Name: "office-to-lab",
			Src4: []string{"100.65.0.0/16"}, Src6: []string{"fd3a:12:34:200::/56"},
			Dst4: []string{"100.66.0.0/16"}, Dst6: []string{"fd3a:12:34:300::/56"},
			Services: []netmap.Service{{Protocol: "any"}}},
		{PolicyID: "dead0000-4444-4c2b-9d1e-dddddddddddd", Name: "empty-destination",
			Src4: []string{"100.64.1.0/24"}, Services: []netmap.Service{{Protocol: "udp", Ports: "53"}}},
	}
}

func TestRenderGatewayGolden(t *testing.T) {
	got, err := RenderGateway(GatewayInput{Interface: "wrn0", Rules: sampleRules(),
		Seed: map[string]Counter{"pol_3f0e8a1c11114c2b9d1eaaaaaaaaaaaa": {Packets: 42, Bytes: 2520}}})
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "gateway.nft", got)
}

func TestRenderGatewayInternetGolden(t *testing.T) {
	rules := []netmap.Rule{{PolicyID: "5e5e0000-5555-4c2b-9d1e-eeeeeeeeeeee", Name: "devices-internet",
		Src4: []string{"100.64.1.0/24"}, Src6: []string{"fd3a:12:34:101::/64"},
		Dst4: []string{"1.0.0.0/8", "2.0.0.0/7", "203.0.113.0/24"}, Dst6: []string{"2000::/3"},
		Services: []netmap.Service{{Protocol: "any"}}}}
	got, err := RenderGateway(GatewayInput{Interface: "wrn0", Rules: rules, Internet: true,
		Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/16"), netip.MustParsePrefix("100.65.0.1/16"), netip.MustParsePrefix("fd3a:12:34:100::1/56")}})
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "gateway-internet.nft", got)
}

func TestRenderExitGolden(t *testing.T) {
	addrs := []netip.Prefix{netip.MustParsePrefix("100.64.1.7/32"), netip.MustParsePrefix("fd3a:12:34:101::7/128")}
	golden(t, "exit.nft", RenderExit("", "wrn0", 0x5752abcd, addrs))
}

func TestRenderGatewayEmpty(t *testing.T) {
	got, err := RenderGateway(GatewayInput{})
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "gateway-empty.nft", got)
}

func TestRenderGatewayErrors(t *testing.T) {
	for _, r := range []netmap.Rule{
		{Name: "bad-port", Src4: []string{"10.0.0.0/8"}, Dst4: []string{"10.0.0.1"}, Services: []netmap.Service{{Protocol: "tcp", Ports: "22;drop"}}},
		{Name: "bad-proto", Src4: []string{"10.0.0.0/8"}, Dst4: []string{"10.0.0.1"}, Services: []netmap.Service{{Protocol: "sctp"}}},
		{Name: "wrong-family", Src4: []string{"fd00::/8"}, Dst4: []string{"10.0.0.1"}, Services: []netmap.Service{{Protocol: "any"}}},
		{Name: "bad-cidr", Src4: []string{"10.0.0.0/33"}, Dst4: []string{"10.0.0.1"}, Services: []netmap.Service{{Protocol: "any"}}},
	} {
		if _, err := RenderGateway(GatewayInput{Rules: []netmap.Rule{r}}); err == nil {
			t.Errorf("%s: expected error", r.Name)
		}
	}
}

func TestQuoteStripsInjection(t *testing.T) {
	got, err := RenderGateway(GatewayInput{Rules: []netmap.Rule{{PolicyID: "x", Name: "evil\" ; flush ruleset ; \"",
		Src4: []string{"10.0.0.0/8"}, Dst4: []string{"10.0.0.1"}, Services: []netmap.Service{{Protocol: "any"}}}}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(got, `"evil ; flush ruleset ; "`) != 1 {
		t.Errorf("comment not sanitised:\n%s", got)
	}
}

func TestCounterName(t *testing.T) {
	if got := CounterName("3F0E8A1C-1111-4c2b-9d1e-AAAAAAAAAAAA"); got != "pol_3f0e8a1c11114c2b9d1eaaaaaaaaaaaa" {
		t.Errorf("got %s", got)
	}
}

func TestRenderRouterGolden(t *testing.T) {
	got := RenderRouter("wrn0", []RouterRoute{
		{CIDR: netip.MustParsePrefix("192.168.1.0/24"), Mode: "masquerade"},
		{CIDR: netip.MustParsePrefix("fd00:1::/64"), Mode: "masquerade"},
		{CIDR: netip.MustParsePrefix("10.20.0.0/16"), Mode: "routed"},
		{CIDR: netip.MustParsePrefix("172.16.0.0/12"), Mode: ""},
	})
	golden(t, "router.nft", got)
	if got := RenderRouter("wrn0", []RouterRoute{{CIDR: netip.MustParsePrefix("10.0.0.0/8"), Mode: "routed"}}); got != RenderDelete(RouterTable) {
		t.Errorf("routed-only should delete the table, got:\n%s", got)
	}
}

const sampleJSON = `{"nftables": [{"metainfo": {"version": "1.0.9", "json_schema_version": 1}},
{"table": {"family": "inet", "name": "warrener", "handle": 7}},
{"counter": {"family": "inet", "name": "pol_abc", "table": "warrener", "handle": 2, "packets": 12, "bytes": 720}},
{"counter": {"family": "inet", "name": "pol_def", "table": "warrener", "handle": 3, "packets": 0, "bytes": 0}},
{"chain": {"family": "inet", "table": "warrener", "name": "input", "handle": 1}}]}`

type fakeRunner struct {
	scripts []string
	json    []byte
}

func (f *fakeRunner) Apply(_ context.Context, s string) error {
	f.scripts = append(f.scripts, s)
	return nil
}
func (f *fakeRunner) ListTableJSON(context.Context, string) ([]byte, error) {
	return f.json, nil
}

func TestCounters(t *testing.T) {
	cs, err := Counters(context.Background(), &fakeRunner{json: []byte(sampleJSON)}, GatewayTable)
	if err != nil {
		t.Fatal(err)
	}
	if cs["pol_abc"] != (Counter{12, 720}) || len(cs) != 2 {
		t.Errorf("counters = %+v", cs)
	}
	cs, err = Counters(context.Background(), &fakeRunner{}, GatewayTable)
	if err != nil || len(cs) != 0 {
		t.Errorf("absent table: %v %v", cs, err)
	}
}

func sampleExits() *netmap.GatewayExits {
	return &netmap.GatewayExits{
		Nodes: []netmap.ExitNode{{ID: "x-cobalt", Name: "cobalt", Slot: 3, Local: "100.64.0.1", Remote: "100.64.2.1", MTU: 1356,
			Local4: "169.254.83.7", Peer4: "169.254.83.8", Local6: "fdc8:1f7e:2bd4:83::7", Peer6: "fdc8:1f7e:2bd4:83::8"}},
		Internet4: []string{"1.0.0.0/8", "2.0.0.0/7"},
		Internet6: []string{"2000::/3"},
		Profiles: []netmap.ExitSteer{{ID: "p-web", Name: "web-via-cobalt", Src4: []string{"100.64.1.1/32"}, Src6: []string{"fd3a:12:34:101::1/128"},
			Rules: []netmap.ExitRule{
				{Services: []netmap.Service{{Protocol: "tcp", Ports: "80,443"}, {Protocol: "udp", Ports: "443"}}, Exit: "x-cobalt"},
				{Services: []netmap.Service{{Protocol: "icmp"}}, Exit: ""},
			}}},
	}
}

func TestRenderGatewayExitsGolden(t *testing.T) {
	rules := []netmap.Rule{
		{PolicyID: "5e5e0000-5555-4c2b-9d1e-eeeeeeeeeeee", Name: "devices-internet", Src4: []string{"100.64.1.0/24"},
			Dst4: []string{"1.0.0.0/8"}, Services: []netmap.Service{{Protocol: "any"}}},
		{PolicyID: "6f6f0000-6666-4c2b-9d1e-ffffffffffff", Name: "via-cobalt", Src4: []string{"100.64.1.1/32"},
			Dst4: []string{"1.0.0.0/8"}, Services: []netmap.Service{{Protocol: "any"}}, Exit: "x-cobalt"},
		{PolicyID: "7f7f0000-7777-4c2b-9d1e-ffffffffffff", Name: "via-gone", Src4: []string{"100.64.1.1/32"},
			Dst4: []string{"1.0.0.0/8"}, Services: []netmap.Service{{Protocol: "any"}}, Exit: "x-gone"},
	}
	got, err := RenderGateway(GatewayInput{Interface: "wrn0", Rules: rules, Internet: true, Exits: sampleExits(),
		Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/16")}})
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "gateway-exits.nft", got)
	if strings.Contains(got, "via-gone") {
		t.Error("a rule for an exit node that is not live must allow nothing")
	}
}

func TestRenderGatewayExitsUnknownNode(t *testing.T) {
	ex := sampleExits()
	ex.Profiles[0].Rules[0].Exit = "x-other"
	if _, err := RenderGateway(GatewayInput{Interface: "wrn0", Exits: ex}); err == nil {
		t.Fatal("expected an error for a profile naming an unknown exit node")
	}
}

func TestRenderExitNodeGolden(t *testing.T) {
	golden(t, "exitnode.nft", RenderExitNode(ExitNodeInput{Interface: "wrn0", Device: "wrxe0", Egress: "vpn"}))
	golden(t, "exitnode-any.nft", RenderExitNode(ExitNodeInput{Table: "warrener_exitnode_work", Interface: "wrn-work", Device: "wrxe-work"}))
}
