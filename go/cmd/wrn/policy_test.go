package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

type fakeResolver struct{}

func (fakeResolver) UserID(_ context.Context, r string) (string, error)  { return "u-" + r, nil }
func (fakeResolver) GroupID(_ context.Context, r string) (string, error) { return "g-" + r, nil }
func (fakeResolver) PeerID(_ context.Context, r string) (string, error) {
	if r == "ghost" {
		return "", fmt.Errorf("peer %q not found", r)
	}
	return "p-" + r, nil
}
func (fakeResolver) NetworkID(_ context.Context, r string) (string, error)  { return "n-" + r, nil }
func (fakeResolver) SegmentID(_ context.Context, r string) (string, error)  { return "s-" + r, nil }
func (fakeResolver) RouteID(_ context.Context, r string) (string, error)    { return "r-" + r, nil }
func (fakeResolver) ExitNodeID(_ context.Context, r string) (string, error) { return "x-" + r, nil }

const policyYAML = `
prune: true
policies:
  - name: admins-ssh
    description: Admins may SSH into servers
    from: [group:Admins, "user:alice@example.org"]
    to: [tag:server]
    services: [tcp:22, icmp]
  - name: office-to-lab
    enabled: false
    sources: [network:office]
    destinations: [{type: network, id: lab}]
    services: [any]
  - name: nas
    from: [group:Family]
    to: [cidr:192.168.1.20, "segment:home/servers", route:home-lan/192.168.1.0/24]
    services: ["tcp:445,139", {protocol: udp, ports: "8000-8100"}]
  - name: default-any
    from: [peer:grafana]
    to: [100.64.2.0/24]
  - name: devices-internet
    from: [group:Family]
    to: [internet]
`

func TestPolicyFile(t *testing.T) {
	pf, err := ParsePolicyFile([]byte(policyYAML))
	if err != nil {
		t.Fatal(err)
	}
	in, err := BuildPolicyInputs(context.Background(), fakeResolver{}, pf)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(in)
	want := `[{"name":"admins-ssh","description":"Admins may SSH into servers","enabled":true,"sources":[{"type":"group","id":"g-Admins"},{"type":"user","id":"u-alice@example.org"}],"destinations":[{"type":"tag","value":"server"}],"services":[{"protocol":"tcp","ports":"22"},{"protocol":"icmp"}]},` +
		`{"name":"office-to-lab","enabled":false,"sources":[{"type":"network","id":"n-office"}],"destinations":[{"type":"network","id":"n-lab"}],"services":[{"protocol":"any"}]},` +
		`{"name":"nas","enabled":true,"sources":[{"type":"group","id":"g-Family"}],"destinations":[{"type":"cidr","value":"192.168.1.20/32"},{"type":"segment","id":"s-home/servers"},{"type":"route","id":"r-home-lan/192.168.1.0/24"}],"services":[{"protocol":"tcp","ports":"445,139"},{"protocol":"udp","ports":"8000-8100"}]},` +
		`{"name":"default-any","enabled":true,"sources":[{"type":"peer","id":"p-grafana"}],"destinations":[{"type":"cidr","value":"100.64.2.0/24"}],"services":[{"protocol":"any"}]},` +
		`{"name":"devices-internet","enabled":true,"sources":[{"type":"group","id":"g-Family"}],"destinations":[{"type":"internet"}],"services":[{"protocol":"any"}]}]`
	if string(b) != want {
		t.Errorf("got\n%s\nwant\n%s", b, want)
	}
	if pf.Prune == nil || !*pf.Prune {
		t.Error("prune not parsed")
	}
}

func TestPolicyFileErrors(t *testing.T) {
	for name, y := range map[string]string{
		"dup":      "policies: [{name: a, from: [any], to: [any]}, {name: a, from: [any], to: [any]}]",
		"noname":   "policies: [{from: [any], to: [any]}]",
		"badsel":   "policies: [{name: a, from: [wizard:x], to: [any]}]",
		"badport":  "policies: [{name: a, from: [any], to: [any], services: [tcp:99999]}]",
		"badproto": "policies: [{name: a, from: [any], to: [any], services: [sctp:1]}]",
		"nosource": "policies: [{name: a, to: [any]}]",
		"badpeer":  "policies: [{name: a, from: [peer:ghost], to: [any]}]",
		"notyaml":  "policies: [",
	} {
		pf, err := ParsePolicyFile([]byte(y))
		if err == nil {
			_, err = BuildPolicyInputs(context.Background(), fakeResolver{}, pf)
		}
		if err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
}

func TestSplitPort(t *testing.T) {
	for in, want := range map[string]string{
		"cobalt:22":           "cobalt|22",
		"peer:cobalt:22":      "peer:cobalt|22",
		"cidr:10.0.0.1:445":   "cidr:10.0.0.1|445",
		"[fd00::1]:22":        "fd00::1|22",
		"fd00::1":             "fd00::1|0",
		"cobalt":              "cobalt|0",
		"cidr:192.168.1.0/24": "cidr:192.168.1.0/24|0",
	} {
		h, p := splitPort(in)
		if got := fmt.Sprintf("%s|%d", h, p); got != want {
			t.Errorf("%s → %s, want %s", in, got, want)
		}
	}
}

func TestTestEndpoint(t *testing.T) {
	ctx := context.Background()
	m, err := testEndpoint(ctx, fakeResolver{}, "user:alice", true)
	if err != nil || m["userId"] != "u-alice" {
		t.Errorf("%v %v", m, err)
	}
	if _, err := testEndpoint(ctx, fakeResolver{}, "user:alice", false); err == nil {
		t.Error("user as destination must fail")
	}
	m, _ = testEndpoint(ctx, fakeResolver{}, "192.168.1.20", false)
	if m["cidr"] != "192.168.1.20/32" {
		t.Errorf("%v", m)
	}
	m, _ = testEndpoint(ctx, fakeResolver{}, "cobalt", false)
	if m["peerId"] != "p-cobalt" {
		t.Errorf("%v", m)
	}
}

func TestRootHasCommands(t *testing.T) {
	root := newRoot()
	var names []string
	for _, c := range root.Commands() {
		names = append(names, c.Name())
	}
	for _, want := range []string{"login", "logout", "up", "down", "status", "daemon", "network", "peer", "key", "route", "policy", "user", "group", "version"} {
		if !strings.Contains(" "+strings.Join(names, " ")+" ", " "+want+" ") {
			t.Errorf("missing command %s in %v", want, names)
		}
	}
}

func TestPeerSubcommandsAndPastTense(t *testing.T) {
	root := newRoot()
	peer, _, err := root.Find([]string{"peer"})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"ls", "show", "rm", "tag", "disable", "enable"} {
		if c, _, err := peer.Find([]string{want}); err != nil || c == peer {
			t.Errorf("missing peer %s", want)
		}
	}
	for in, want := range map[string]string{"approve": "approved", "reject": "rejected", "disable": "disabled", "enable": "enabled"} {
		if got := pastTense(in); got != want {
			t.Errorf("pastTense(%q) = %q, want %q", in, got, want)
		}
	}
}
