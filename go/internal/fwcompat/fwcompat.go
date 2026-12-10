// Package fwcompat keeps forwarding through the Warrener interface working on hosts whose
// iptables FORWARD chain drops by default — Docker sets `-P FORWARD DROP` (and adds the
// DOCKER-USER chain for admin rules), ufw does the same.
//
// nftables evaluates every base chain registered on a hook and a drop in any of them is
// final, so the accept verdicts of `table inet warrener` alone cannot get packets past an
// iptables(-nft or -legacy) FORWARD chain with policy DROP. When iptables shows such a chain,
// wrn inserts narrowly scoped ACCEPT rules — into DOCKER-USER when it exists (Docker's
// documented place for them), otherwise at the top of FORWARD — and removes them on
// teardown. Policy enforcement is unaffected: the `inet warrener` forward chain still sees
// every packet and drops what no policy allows.
//
// Hosts without iptables, or whose FORWARD policy is ACCEPT, are left alone.
package fwcompat

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"net/netip"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

// Comment tags every rule the default instance installs (Manager.Comment for named instances).
const Comment = "warrener"

// Runner executes iptables/ip6tables (fake in tests).
type Runner interface {
	// Run executes bin with args and returns combined output.
	Run(ctx context.Context, bin string, args ...string) (string, error)
}

// Exec runs the real binaries.
type Exec struct{}

// Run implements Runner.
func (Exec) Run(ctx context.Context, bin string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	path, err := exec.LookPath(bin)
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, path, args...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err = cmd.Run()
	return out.String(), err
}

// Rule is one iptables rule specification (without the chain).
type Rule struct {
	V6   bool // ip6tables instead of iptables
	Args []string
}

func (r Rule) key() string {
	return fmt.Sprintf("%v %s", r.V6, strings.Join(r.Args, " "))
}

func accept(v6 bool, args ...string) Rule {
	return Rule{V6: v6, Args: append(args, "-m", "comment", "--comment", Comment, "-j", "ACCEPT")}
}

// GatewayRules: the hub forwards between tunnels, wrn0 → wrn0; with internet it also lets
// tunnel traffic out through the host's other interfaces and the replies back in.
func GatewayRules(iface string, internet bool) []Rule {
	out := []Rule{
		accept(false, "-i", iface, "-o", iface),
		accept(true, "-i", iface, "-o", iface),
	}
	if internet {
		for _, v6 := range []bool{false, true} {
			out = append(out,
				accept(v6, "-i", iface, "!", "-o", iface),
				accept(v6, "-o", iface, "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED"))
		}
	}
	return out
}

// RouterRules: a subnet router forwards from the tunnel into its approved routes, and the
// replies back.
func RouterRules(iface string, routes []netip.Prefix) []Rule {
	var v4, v6 bool
	var out []Rule
	for _, p := range routes {
		is6 := p.Addr().Is6()
		out = append(out, accept(is6, "-i", iface, "-d", p.Masked().String()))
		if is6 {
			v6 = true
		} else {
			v4 = true
		}
	}
	for _, fam := range []struct{ on, v6 bool }{{v4, false}, {v6, true}} {
		if fam.on {
			out = append(out, accept(fam.v6, "-o", iface, "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED"))
		}
	}
	return out
}

// ExitNodeRules: an exit node forwards from its GRE device to the egress (any interface without one), and the
// replies back.
func ExitNodeRules(dev, egress string) []Rule {
	var out []Rule
	for _, v6 := range []bool{false, true} {
		if egress != "" {
			out = append(out, accept(v6, "-i", dev, "-o", egress))
		} else {
			out = append(out, accept(v6, "-i", dev))
		}
		out = append(out, accept(v6, "-o", dev, "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED"))
	}
	return out
}

type installed struct {
	chain string
	rule  Rule
}

// Manager installs and removes the compat rules.
type Manager struct {
	Run Runner
	Log *slog.Logger
	// Comment replaces the default tag, so instances never adopt or delete each other's rules.
	Comment string

	mu      sync.Mutex
	current []installed
}

func bin(v6 bool) string {
	if v6 {
		return "ip6tables"
	}
	return "iptables"
}

// chainFor returns the chain to insert into for one family, or "" when nothing is needed
// (no iptables, no FORWARD chain, policy ACCEPT without DOCKER-USER).
func (m *Manager) chainFor(ctx context.Context, v6 bool) string {
	out, err := m.Run.Run(ctx, bin(v6), "-w", "-S", "FORWARD")
	if err != nil {
		return ""
	}
	if _, err := m.Run.Run(ctx, bin(v6), "-w", "-S", "DOCKER-USER"); err == nil {
		return "DOCKER-USER"
	}
	for _, line := range strings.Split(out, "\n") {
		if f := strings.Fields(line); len(f) == 3 && f[0] == "-P" && f[1] == "FORWARD" && f[2] != "ACCEPT" {
			return "FORWARD"
		}
	}
	return ""
}

// Ensure makes the installed rules equal to want (idempotent; checks with -C before
// inserting, so rules left by a previous run are adopted, not duplicated). A failing rule
// is reported in the error; the others are still installed.
func (m *Manager) Ensure(ctx context.Context, want []Rule) error {
	if m == nil || m.Run == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(want) == 0 && len(m.current) == 0 {
		return nil // nothing configured, nothing wanted: don't exec iptables at all
	}
	chains := map[bool]string{}
	for _, v6 := range []bool{false, true} {
		needs := slices.ContainsFunc(want, func(r Rule) bool { return r.V6 == v6 })
		if needs {
			chains[v6] = m.chainFor(ctx, v6)
		}
	}
	var next []installed
	var errs []string
	for _, r := range want {
		r = m.tag(r)
		chain := chains[r.V6]
		if chain == "" {
			continue
		}
		b := bin(r.V6)
		if _, err := m.Run.Run(ctx, b, append([]string{"-w", "-C", chain}, r.Args...)...); err != nil {
			if out, err := m.Run.Run(ctx, b, append([]string{"-w", "-I", chain, "1"}, r.Args...)...); err != nil {
				errs = append(errs, fmt.Sprintf("%s -I %s %s: %v: %s", b, chain, strings.Join(r.Args, " "), err, strings.TrimSpace(out)))
				continue
			}
			m.Log.Info("inserted iptables accept rule for forwarding (host FORWARD chain drops by default)",
				"cmd", b, "chain", chain, "rule", strings.Join(r.Args, " "))
		}
		next = append(next, installed{chain: chain, rule: r})
	}
	// Remove what is no longer wanted.
	for _, old := range m.current {
		if !slices.ContainsFunc(next, func(n installed) bool { return n.chain == old.chain && n.rule.key() == old.rule.key() }) {
			m.delete(ctx, old)
		}
	}
	m.current = next
	if len(errs) > 0 {
		return fmt.Errorf("iptables compat: %s", strings.Join(errs, "; "))
	}
	return nil
}

func (m *Manager) delete(ctx context.Context, in installed) {
	b := bin(in.rule.V6)
	// -D removes one copy; loop in case it was inserted twice by hand.
	for i := 0; i < 8; i++ {
		if _, err := m.Run.Run(ctx, b, append([]string{"-w", "-D", in.chain}, in.rule.Args...)...); err != nil {
			return
		}
		if i == 0 {
			m.Log.Info("removed iptables accept rule", "cmd", b, "chain", in.chain, "rule", strings.Join(in.rule.Args, " "))
		}
	}
}

// Remove deletes every rule this manager installed.
func (m *Manager) Remove(ctx context.Context) {
	if m == nil || m.Run == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, in := range m.current {
		m.delete(ctx, in)
	}
	m.current = nil
}

// tag swaps the default comment for the manager's own.
func (m *Manager) tag(r Rule) Rule {
	if m.Comment == "" || m.Comment == Comment {
		return r
	}
	args := slices.Clone(r.Args)
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--comment" && args[i+1] == Comment {
			args[i+1] = m.Comment
		}
	}
	return Rule{V6: r.V6, Args: args}
}
