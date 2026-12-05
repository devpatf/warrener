package fwcompat

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/netip"
	"slices"
	"strings"
	"testing"
)

// fakeTables simulates iptables/ip6tables: chains with rules and FORWARD policies.
type fakeTables struct {
	missing map[string]bool                // binary not installed
	policy  map[string]string              // bin → FORWARD policy
	chains  map[string]map[string][]string // bin → chain → rules (joined args)
	calls   []string
}

func newFake() *fakeTables {
	return &fakeTables{missing: map[string]bool{}, policy: map[string]string{}, chains: map[string]map[string][]string{}}
}

func (f *fakeTables) docker(bin string) {
	f.policy[bin] = "DROP"
	f.chains[bin] = map[string][]string{"FORWARD": {"-j DOCKER-USER", "-j DOCKER-FORWARD"}, "DOCKER-USER": nil}
}

func (f *fakeTables) Run(_ context.Context, bin string, args ...string) (string, error) {
	f.calls = append(f.calls, bin+" "+strings.Join(args, " "))
	if f.missing[bin] {
		return "", errors.New("executable file not found")
	}
	if args[0] == "-w" {
		args = args[1:]
	}
	chains := f.chains[bin]
	if chains == nil {
		chains = map[string][]string{"FORWARD": nil}
		f.chains[bin] = chains
	}
	op, chain := args[0], args[1]
	rules, ok := chains[chain]
	if !ok {
		return "iptables: No chain/target/match by that name.", errors.New("exit status 1")
	}
	switch op {
	case "-S":
		pol := f.policy[bin]
		if pol == "" {
			pol = "ACCEPT"
		}
		var b strings.Builder
		if chain == "FORWARD" {
			b.WriteString("-P FORWARD " + pol + "\n")
		} else {
			b.WriteString("-N " + chain + "\n")
		}
		for _, r := range rules {
			b.WriteString("-A " + chain + " " + r + "\n")
		}
		return b.String(), nil
	case "-C":
		if slices.Contains(rules, strings.Join(args[2:], " ")) {
			return "", nil
		}
		return "iptables: Bad rule.", errors.New("exit status 1")
	case "-I":
		chains[chain] = append([]string{strings.Join(args[3:], " ")}, rules...)
		return "", nil
	case "-D":
		r := strings.Join(args[2:], " ")
		if i := slices.Index(rules, r); i >= 0 {
			chains[chain] = slices.Delete(rules, i, i+1)
			return "", nil
		}
		return "iptables: Bad rule.", errors.New("exit status 1")
	}
	return "", errors.New("unsupported")
}

func newManager(f *fakeTables) *Manager {
	return &Manager{Run: f, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

const gwRule = "-i wrn0 -o wrn0 -m comment --comment warrener -j ACCEPT"

func TestGatewayOnDockerHostUsesDockerUser(t *testing.T) {
	f := newFake()
	f.docker("iptables")
	f.docker("ip6tables")
	m := newManager(f)
	ctx := context.Background()
	for i := 0; i < 2; i++ { // idempotent
		if err := m.Ensure(ctx, GatewayRules("wrn0", false)); err != nil {
			t.Fatal(err)
		}
	}
	for _, b := range []string{"iptables", "ip6tables"} {
		if got := f.chains[b]["DOCKER-USER"]; !slices.Equal(got, []string{gwRule}) {
			t.Errorf("%s DOCKER-USER = %q", b, got)
		}
		if got := f.chains[b]["FORWARD"]; len(got) != 2 {
			t.Errorf("%s FORWARD touched: %q", b, got)
		}
	}
	m.Remove(ctx)
	for _, b := range []string{"iptables", "ip6tables"} {
		if got := f.chains[b]["DOCKER-USER"]; len(got) != 0 {
			t.Errorf("%s DOCKER-USER after Remove = %q", b, got)
		}
	}
}

func TestPolicyDropWithoutDockerUsesForward(t *testing.T) {
	f := newFake()
	f.policy["iptables"] = "DROP"
	f.chains["iptables"] = map[string][]string{"FORWARD": {"-j ufw-before-forward"}}
	f.missing["ip6tables"] = true
	m := newManager(f)
	if err := m.Ensure(context.Background(), GatewayRules("wrn0", false)); err != nil {
		t.Fatal(err)
	}
	if got := f.chains["iptables"]["FORWARD"]; got[0] != gwRule || len(got) != 2 {
		t.Errorf("FORWARD = %q", got)
	}
}

func TestAcceptPolicyOrNoIptablesIsLeftAlone(t *testing.T) {
	f := newFake() // policy ACCEPT, no DOCKER-USER (e.g. inside a container netns)
	m := newManager(f)
	if err := m.Ensure(context.Background(), GatewayRules("wrn0", false)); err != nil {
		t.Fatal(err)
	}
	if got := f.chains["iptables"]["FORWARD"]; len(got) != 0 {
		t.Errorf("FORWARD = %q", got)
	}
	g := newFake()
	g.missing["iptables"], g.missing["ip6tables"] = true, true
	if err := newManager(g).Ensure(context.Background(), GatewayRules("wrn0", false)); err != nil {
		t.Fatal(err)
	}
}

func TestNothingWantedNeverExecs(t *testing.T) {
	f := newFake()
	m := newManager(f)
	if err := m.Ensure(context.Background(), RouterRules("wrn0", nil)); err != nil {
		t.Fatal(err)
	}
	if len(f.calls) != 0 {
		t.Errorf("plain device ran iptables: %q", f.calls)
	}
	var nilMgr *Manager
	if err := nilMgr.Ensure(context.Background(), GatewayRules("wrn0", false)); err != nil {
		t.Fatal(err)
	}
	nilMgr.Remove(context.Background())
}

func TestRouterRulesFollowRoutes(t *testing.T) {
	f := newFake()
	f.docker("iptables")
	f.docker("ip6tables")
	m := newManager(f)
	ctx := context.Background()
	routes := []netip.Prefix{netip.MustParsePrefix("192.168.1.0/24"), netip.MustParsePrefix("fd00:1::/64")}
	if err := m.Ensure(ctx, RouterRules("wrn0", routes)); err != nil {
		t.Fatal(err)
	}
	v4 := f.chains["iptables"]["DOCKER-USER"]
	if len(v4) != 2 || !slices.Contains(v4, "-i wrn0 -d 192.168.1.0/24 -m comment --comment warrener -j ACCEPT") ||
		!slices.Contains(v4, "-o wrn0 -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment warrener -j ACCEPT") {
		t.Errorf("v4 = %q", v4)
	}
	if v6 := f.chains["ip6tables"]["DOCKER-USER"]; len(v6) != 2 || !slices.Contains(v6, "-i wrn0 -d fd00:1::/64 -m comment --comment warrener -j ACCEPT") {
		t.Errorf("v6 = %q", v6)
	}
	// v6 route withdrawn → its rules go, v4 stays.
	if err := m.Ensure(ctx, RouterRules("wrn0", routes[:1])); err != nil {
		t.Fatal(err)
	}
	if v6 := f.chains["ip6tables"]["DOCKER-USER"]; len(v6) != 0 {
		t.Errorf("v6 after withdraw = %q", v6)
	}
	if v4 := f.chains["iptables"]["DOCKER-USER"]; len(v4) != 2 {
		t.Errorf("v4 after withdraw = %q", v4)
	}
	// All routes gone → everything removed.
	if err := m.Ensure(ctx, RouterRules("wrn0", nil)); err != nil {
		t.Fatal(err)
	}
	if v4 := f.chains["iptables"]["DOCKER-USER"]; len(v4) != 0 {
		t.Errorf("v4 after removal = %q", v4)
	}
}

func TestAdoptsRuleLeftByPreviousRun(t *testing.T) {
	f := newFake()
	f.docker("iptables")
	f.missing["ip6tables"] = true
	f.chains["iptables"]["DOCKER-USER"] = []string{gwRule}
	m := newManager(f)
	if err := m.Ensure(context.Background(), GatewayRules("wrn0", false)); err != nil {
		t.Fatal(err)
	}
	if got := f.chains["iptables"]["DOCKER-USER"]; len(got) != 1 {
		t.Errorf("duplicated: %q", got)
	}
	m.Remove(context.Background())
	if got := f.chains["iptables"]["DOCKER-USER"]; len(got) != 0 {
		t.Errorf("not removed: %q", got)
	}
}

func TestGatewayInternetAddsEgressAndRepliesAndDropsThemAgain(t *testing.T) {
	f := newFake()
	f.docker("iptables")
	f.docker("ip6tables")
	m := newManager(f)
	ctx := context.Background()
	if err := m.Ensure(ctx, GatewayRules("wrn0", true)); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"-o wrn0 -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment warrener -j ACCEPT",
		"-i wrn0 ! -o wrn0 -m comment --comment warrener -j ACCEPT",
		gwRule,
	}
	for _, b := range []string{"iptables", "ip6tables"} {
		if got := f.chains[b]["DOCKER-USER"]; !slices.Equal(got, want) {
			t.Errorf("%s DOCKER-USER = %q", b, got)
		}
	}
	// The last internet policy is gone: back to tunnel-to-tunnel only.
	if err := m.Ensure(ctx, GatewayRules("wrn0", false)); err != nil {
		t.Fatal(err)
	}
	for _, b := range []string{"iptables", "ip6tables"} {
		if got := f.chains[b]["DOCKER-USER"]; !slices.Equal(got, []string{gwRule}) {
			t.Errorf("%s DOCKER-USER = %q", b, got)
		}
	}
}
