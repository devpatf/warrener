// Package nft renders the Warrener nftables tables as nft(8) text and applies
// them atomically with `nft -f -`. Only the tables `inet warrener` (gateway)
// and `inet warrener_router` (subnet router) are ever touched.
package nft

import (
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/devpatf/warrener/go/pkg/netmap"
)

// Table names of the default instance (named instances append _<name>, see internal/instance).
const (
	GatewayTable = "warrener"
	RouterTable  = "warrener_router"
)

// Counter holds packet/byte values of a named counter.
type Counter struct {
	Packets int64
	Bytes   int64
}

// GatewayInput is everything the gateway ruleset depends on.
type GatewayInput struct {
	Table     string // default GatewayTable
	Interface string
	Rules     []netmap.Rule
	// Internet: rules may send traffic out of other interfaces (destination `internet`):
	// accept the replies and masquerade the egress. The policies also decide about traffic to the
	// host's own other addresses (a public address where the server runs too), except Addresses.
	Internet bool
	// Addresses are the gateway's overlay addresses (interface addresses); they keep the input rules above.
	Addresses []netip.Prefix
	// Seed carries current counter values (by counter name) so counters stay
	// cumulative across atomic replacements.
	Seed map[string]Counter
	// Exits steers chosen traffic to exit nodes (GRE devices wrx<slot>, contracts §4 Exits).
	Exits *netmap.GatewayExits
}

// Exit-node constants shared with internal/wg (duplicated to keep nft free of netlink).
const (
	exitMarkBase = 0x57580000
	exitMarkMask = 0xffffff00
	exitDevices  = `"wrx*"`
)

func exitDevice(slot int) string { return fmt.Sprintf(`"wrx%d"`, slot) }

// CounterName returns the named counter for a policy: pol_<id without dashes>.
func CounterName(policyID string) string {
	var b strings.Builder
	b.WriteString("pol_")
	for _, r := range strings.ToLower(policyID) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

var portsRe = regexp.MustCompile(`^\d{1,5}(-\d{1,5})?$`)

// formatPorts turns "80,443" / "8000-8100" into nft set syntax.
func formatPorts(spec string) (string, error) {
	var parts []string
	for _, p := range strings.Split(spec, ",") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if !portsRe.MatchString(p) {
			return "", fmt.Errorf("invalid port spec %q", spec)
		}
		for _, n := range strings.Split(p, "-") {
			v, _ := strconv.Atoi(n)
			if v < 0 || v > 65535 {
				return "", fmt.Errorf("port out of range in %q", spec)
			}
		}
		parts = append(parts, p)
	}
	if len(parts) == 0 {
		return "", fmt.Errorf("empty port spec")
	}
	return "{ " + strings.Join(parts, ", ") + " }", nil
}

// normalize parses, masks, dedupes and drops prefixes contained in others, so
// interval sets never hold overlapping elements. want4 selects the family.
func normalize(in []string, want4 bool) ([]string, error) {
	var ps []netip.Prefix
	for _, s := range in {
		p, err := netmap.ParsePrefix(s)
		if err != nil {
			return nil, err
		}
		p = p.Masked()
		if p.Addr().Is4() != want4 {
			return nil, fmt.Errorf("prefix %s in wrong address family set", s)
		}
		ps = append(ps, p)
	}
	slices.SortFunc(ps, func(a, b netip.Prefix) int {
		if a.Bits() != b.Bits() {
			return a.Bits() - b.Bits()
		}
		return a.Addr().Compare(b.Addr())
	})
	var kept []netip.Prefix
	for _, p := range ps {
		covered := false
		for _, k := range kept {
			if k.Contains(p.Addr()) && k.Bits() <= p.Bits() {
				covered = true
				break
			}
		}
		if !covered {
			kept = append(kept, p)
		}
	}
	slices.SortFunc(kept, func(a, b netip.Prefix) int {
		if c := a.Addr().Compare(b.Addr()); c != 0 {
			return c
		}
		return a.Bits() - b.Bits()
	})
	out := make([]string, len(kept))
	for i, p := range kept {
		if p.IsSingleIP() {
			out[i] = p.Addr().String()
		} else {
			out[i] = p.String()
		}
	}
	return out, nil
}

func quote(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == '"' || r == '\\' || r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	if len(s) > 120 {
		s = s[:120]
	}
	return `"` + s + `"`
}

// family describes one address family of a rule.
type family struct {
	tag, setType, match, icmp string
}

var (
	fam4 = family{tag: "4", setType: "ipv4_addr", match: "ip", icmp: "icmp"}
	fam6 = family{tag: "6", setType: "ipv6_addr", match: "ip6", icmp: "ipv6-icmp"}
)

func writeSet(b *strings.Builder, name, typ string, elems []string) {
	fmt.Fprintf(b, "\tset %s {\n\t\ttype %s\n\t\tflags interval\n\t\telements = { %s }\n\t}\n", name, typ, strings.Join(elems, ", "))
}

// serviceMatch renders the l4 match of a service (with a leading space; empty for any).
func serviceMatch(s netmap.Service, f family) (string, error) {
	switch strings.ToLower(s.Protocol) {
	case "any", "":
		return "", nil
	case "icmp":
		return " meta l4proto " + f.icmp, nil
	case "tcp", "udp":
		ports, err := formatPorts(s.Ports)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf(" %s dport %s", strings.ToLower(s.Protocol), ports), nil
	default:
		return "", fmt.Errorf("unknown protocol %q", s.Protocol)
	}
}

// renderSteering renders the exit-node sets and chains: steer (prerouting/mangle) with one chain per profile,
// and clamp (forward/mangle). It returns the sets and the chains.
func renderSteering(qi string, ex *netmap.GatewayExits) (sets, chains string, err error) {
	if ex == nil || len(ex.Nodes) == 0 {
		return "", "", nil
	}
	slotOf := map[string]int{}
	for _, n := range ex.Nodes {
		slotOf[n.ID] = n.Slot
	}
	var sb, cb, pb strings.Builder
	inet4, err := normalize(ex.Internet4, true)
	if err != nil {
		return "", "", err
	}
	inet6, err := normalize(ex.Internet6, false)
	if err != nil {
		return "", "", err
	}
	if len(inet4) > 0 {
		writeSet(&sb, "exit_inet4", fam4.setType, inet4)
	}
	if len(inet6) > 0 {
		writeSet(&sb, "exit_inet6", fam6.setType, inet6)
	}
	fmt.Fprintf(&cb, "\tchain steer {\n\t\ttype filter hook prerouting priority mangle; policy accept;\n")
	// Replies from an exit node: the exit's mark lets strict reverse-path filtering find them (src_valid_mark).
	fmt.Fprintf(&cb, "\t\tiifname %s meta mark set ct mark\n", exitDevices)
	fmt.Fprintf(&cb, "\t\tiifname %s ct mark & 0x%08x == 0x%08x meta mark set ct mark return\n", qi, exitMarkMask, exitMarkBase)
	fmt.Fprintf(&cb, "\t\tiifname %s ct state != new return\n", qi)
	for i, p := range ex.Profiles {
		chain := fmt.Sprintf("x%d", i+1)
		var rules []string
		for _, r := range p.Rules {
			mark := ""
			if r.Exit != "" {
				slot, ok := slotOf[r.Exit]
				if !ok {
					return "", "", fmt.Errorf("profile %q: unknown exit node %s", p.Name, r.Exit)
				}
				mark = fmt.Sprintf(" meta mark set 0x%08x ct mark set meta mark", exitMarkBase+slot)
			}
			for _, s := range r.Services {
				for _, f := range []family{fam4, fam6} {
					l4, err := serviceMatch(s, f)
					if err != nil {
						return "", "", fmt.Errorf("profile %q: %w", p.Name, err)
					}
					m := fmt.Sprintf("meta nfproto ipv%s%s", f.tag, l4)
					rules = append(rules, fmt.Sprintf("\t\t%s%s return\n", m, mark))
				}
			}
		}
		used := false
		for _, f := range []family{fam4, fam6} {
			srcIn, inet := p.Src4, inet4
			if f.tag == "6" {
				srcIn, inet = p.Src6, inet6
			}
			src, err := normalize(srcIn, f.tag == "4")
			if err != nil {
				return "", "", fmt.Errorf("profile %q: %w", p.Name, err)
			}
			if len(src) == 0 || len(inet) == 0 {
				continue
			}
			set := fmt.Sprintf("%s_src%s", chain, f.tag)
			writeSet(&sb, set, f.setType, src)
			fmt.Fprintf(&cb, "\t\tiifname %s %s saddr @%s %s daddr @exit_inet%s jump %s\n", qi, f.match, set, f.match, f.tag, chain)
			used = true
		}
		if !used {
			continue
		}
		fmt.Fprintf(&pb, "\tchain %s {\n", chain)
		for _, l := range dedupe(rules) {
			pb.WriteString(l)
		}
		fmt.Fprintf(&pb, "\t}\n")
	}
	fmt.Fprintf(&cb, "\t}\n")
	cb.WriteString(pb.String())
	// GRE costs 24 bytes: keep TCP segments within the exit link's MTU.
	fmt.Fprintf(&cb, "\tchain clamp {\n\t\ttype filter hook forward priority mangle; policy accept;\n")
	fmt.Fprintf(&cb, "\t\toifname %s tcp flags syn tcp option maxseg size set rt mtu\n\t}\n", exitDevices)
	return sb.String(), cb.String(), nil
}

func dedupe(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// RenderGateway renders the full transaction replacing `table inet warrener`.
func RenderGateway(in GatewayInput) (string, error) {
	iface := in.Interface
	if iface == "" {
		iface = netmap.DefaultInterface
	}
	table := in.Table
	if table == "" {
		table = GatewayTable
	}
	qi := quote(iface)

	var sets, counters, policies strings.Builder
	seenCounter := map[string]bool{}
	slotOf := map[string]int{}
	if in.Exits != nil {
		for _, n := range in.Exits.Nodes {
			slotOf[n.ID] = n.Slot
		}
	}
	hasExits := len(slotOf) > 0
	for i, r := range in.Rules {
		// With exit nodes, a rule covers either the traffic leaving through its exit node or everything else.
		oif := ""
		if r.Exit != "" {
			slot, ok := slotOf[r.Exit]
			if !ok {
				continue // exit node not live: the rule allows nothing
			}
			oif = "oifname " + exitDevice(slot) + " "
		} else if hasExits {
			oif = "oifname != " + exitDevices + " "
		}
		n := i + 1
		cname := CounterName(r.PolicyID)
		if cname == "pol_" {
			cname = fmt.Sprintf("pol_rule%d", n)
		}
		var lines []string
		for _, f := range []family{fam4, fam6} {
			srcIn, dstIn := r.Src4, r.Dst4
			if f.tag == "6" {
				srcIn, dstIn = r.Src6, r.Dst6
			}
			src, err := normalize(srcIn, f.tag == "4")
			if err != nil {
				return "", fmt.Errorf("rule %q: %w", r.Name, err)
			}
			dst, err := normalize(dstIn, f.tag == "4")
			if err != nil {
				return "", fmt.Errorf("rule %q: %w", r.Name, err)
			}
			if len(src) == 0 || len(dst) == 0 || len(r.Services) == 0 {
				continue
			}
			srcSet := fmt.Sprintf("p%d_src%s", n, f.tag)
			dstSet := fmt.Sprintf("p%d_dst%s", n, f.tag)
			writeSet(&sets, srcSet, f.setType, src)
			writeSet(&sets, dstSet, f.setType, dst)
			prefix := fmt.Sprintf("%s%s saddr @%s %s daddr @%s", oif, f.match, srcSet, f.match, dstSet)
			for _, s := range r.Services {
				l4, err := serviceMatch(s, f)
				if err != nil {
					return "", fmt.Errorf("rule %q: %w", r.Name, err)
				}
				lines = append(lines, fmt.Sprintf("\t\t%s%s counter name %q accept comment %s\n", prefix, l4, cname, quote(r.Name)))
			}
		}
		if len(lines) == 0 {
			continue
		}
		if !seenCounter[cname] {
			seenCounter[cname] = true
			c := in.Seed[cname]
			fmt.Fprintf(&counters, "\tcounter %s {\n\t\tpackets %d bytes %d\n\t}\n", cname, c.Packets, c.Bytes)
		}
		for _, l := range lines {
			policies.WriteString(l)
		}
	}

	steerSets, steerChains, err := renderSteering(qi, in.Exits)
	if err != nil {
		return "", err
	}

	var b strings.Builder
	fmt.Fprintf(&b, "# generated by wrn — do not edit\n")
	fmt.Fprintf(&b, "table inet %s\n", table)
	fmt.Fprintf(&b, "delete table inet %s\n", table)
	fmt.Fprintf(&b, "table inet %s {\n", table)
	b.WriteString(counters.String())
	b.WriteString(sets.String())
	b.WriteString(steerSets)
	fmt.Fprintf(&b, "\tchain input {\n\t\ttype filter hook input priority 0; policy accept;\n")
	fmt.Fprintf(&b, "\t\tiifname %s ct state established,related accept\n", qi)
	fmt.Fprintf(&b, "\t\tiifname %s meta l4proto { icmp, ipv6-icmp } accept\n", qi)
	fmt.Fprintf(&b, "\t\tiifname %s udp dport 53 accept\n", qi)
	fmt.Fprintf(&b, "\t\tiifname %s tcp dport 53 accept\n", qi)
	if in.Exits != nil && len(in.Exits.Nodes) > 0 {
		// The GRE tunnels to the exit nodes (WireGuard vouches for the outer source address).
		var remotes []string
		for _, n := range in.Exits.Nodes {
			if a, err := netip.ParseAddr(n.Remote); err == nil && a.Is4() {
				remotes = append(remotes, a.String())
			}
		}
		slices.Sort(remotes)
		if len(remotes) > 0 {
			fmt.Fprintf(&b, "\t\tiifname %s ip saddr { %s } meta l4proto gre accept\n", qi, strings.Join(slices.Compact(remotes), ", "))
		}
	}
	if in.Internet {
		// The host's other addresses are internet destinations like any other (e.g. the public address of a
		// server on the same host): the policies decide. The overlay addresses keep ICMP and DNS only.
		for _, f := range []family{fam4, fam6} {
			var own []string
			for _, a := range in.Addresses {
				if a.Addr().Is4() == (f.tag == "4") {
					own = append(own, a.Addr().String())
				}
			}
			if len(own) == 0 {
				fmt.Fprintf(&b, "\t\tiifname %s meta nfproto ipv%s jump policies\n", qi, f.tag)
			} else {
				fmt.Fprintf(&b, "\t\tiifname %s %s daddr != { %s } jump policies\n", qi, f.match, strings.Join(own, ", "))
			}
		}
	}
	fmt.Fprintf(&b, "\t\tiifname %s counter drop\n\t}\n", qi)
	fmt.Fprintf(&b, "\tchain forward {\n\t\ttype filter hook forward priority 0; policy accept;\n")
	fmt.Fprintf(&b, "\t\tiifname %s ct state established,related accept\n", qi)
	fmt.Fprintf(&b, "\t\tiifname %s ct state invalid drop\n", qi)
	fmt.Fprintf(&b, "\t\tiifname %s jump policies\n", qi)
	if in.Internet {
		// Replies from the internet; new connections into the tunnel stay dropped below.
		fmt.Fprintf(&b, "\t\toifname %s ct state established,related accept\n", qi)
	}
	fmt.Fprintf(&b, "\t\toifname %s counter drop\n\t}\n", qi)
	fmt.Fprintf(&b, "\tchain policies {\n")
	b.WriteString(policies.String())
	fmt.Fprintf(&b, "\t\tcounter drop\n\t}\n")
	b.WriteString(steerChains)
	if in.Internet {
		// Only what the policies let out leaves through another interface: give it the host's address.
		fmt.Fprintf(&b, "\tchain postrouting {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n")
		fmt.Fprintf(&b, "\t\tiifname %s oifname != %s masquerade\n\t}\n", qi, qi)
	}
	b.WriteString("}\n")
	return b.String(), nil
}

// CounterPolicies maps counter names back to policy IDs for status reports.
func CounterPolicies(rules []netmap.Rule) map[string]string {
	m := map[string]string{}
	for _, r := range rules {
		if r.PolicyID != "" {
			m[CounterName(r.PolicyID)] = r.PolicyID
		}
	}
	return m
}

// RenderDelete renders a transaction that removes table (if present).
func RenderDelete(table string) string {
	return fmt.Sprintf("table inet %s\ndelete table inet %s\n", table, table)
}

// ExitTable is the table of a device that routes all traffic through the tunnel (Linux, default instance).
const ExitTable = "warrener_exit"

// RenderExit renders `table inet warrener_exit` for a peer routing all traffic through iface, like wg-quick:
// the encrypted UDP packets carry fwmark mark (set by WireGuard) and their replies get it back from conntrack,
// so reverse-path filtering finds them in the main table; packets for the tunnel addresses that arrive on
// another interface are dropped. addrs are the tunnel's own addresses.
func RenderExit(table, iface string, mark uint32, addrs []netip.Prefix) string {
	if table == "" {
		table = ExitTable
	}
	if iface == "" {
		iface = netmap.DefaultInterface
	}
	qi := quote(iface)
	var b strings.Builder
	fmt.Fprintf(&b, "# generated by wrn — do not edit\n")
	fmt.Fprintf(&b, "table inet %s\n", table)
	fmt.Fprintf(&b, "delete table inet %s\n", table)
	fmt.Fprintf(&b, "table inet %s {\n", table)
	fmt.Fprintf(&b, "\tchain preraw {\n\t\ttype filter hook prerouting priority raw; policy accept;\n")
	for _, a := range addrs {
		f := "ip"
		if a.Addr().Is6() {
			f = "ip6"
		}
		fmt.Fprintf(&b, "\t\tiifname != %s %s daddr %s fib saddr type != local drop\n", qi, f, a.Addr())
	}
	fmt.Fprintf(&b, "\t}\n")
	fmt.Fprintf(&b, "\tchain premangle {\n\t\ttype filter hook prerouting priority mangle; policy accept;\n")
	fmt.Fprintf(&b, "\t\tmeta l4proto udp meta mark set ct mark\n\t}\n")
	fmt.Fprintf(&b, "\tchain postmangle {\n\t\ttype filter hook postrouting priority mangle; policy accept;\n")
	fmt.Fprintf(&b, "\t\tmeta l4proto udp meta mark 0x%08x ct mark set meta mark\n\t}\n}\n", mark)
	return b.String()
}

// RouterRoute is an approved advertised route on a subnet router.
type RouterRoute struct {
	CIDR netip.Prefix
	Mode string
}

// RenderRouter renders `table inet warrener_router`: source NAT for
// masquerade routes. It returns a delete-only transaction if none masquerade.
func RenderRouter(iface string, routes []RouterRoute) string {
	return RenderRouterTable(RouterTable, iface, routes)
}

// RenderRouterTable is RenderRouter for a given table name (one per instance).
func RenderRouterTable(table, iface string, routes []RouterRoute) string {
	if table == "" {
		table = RouterTable
	}
	if iface == "" {
		iface = netmap.DefaultInterface
	}
	var v4, v6 []string
	for _, r := range routes {
		if r.Mode != netmap.ModeMasquerade && r.Mode != "" {
			continue
		}
		p := r.CIDR.Masked()
		if p.Addr().Is4() {
			v4 = append(v4, p.String())
		} else {
			v6 = append(v6, p.String())
		}
	}
	if len(v4)+len(v6) == 0 {
		return RenderDelete(table)
	}
	slices.Sort(v4)
	slices.Sort(v6)
	qi := quote(iface)
	var b strings.Builder
	fmt.Fprintf(&b, "# generated by wrn — do not edit\n")
	fmt.Fprintf(&b, "table inet %s\n", table)
	fmt.Fprintf(&b, "delete table inet %s\n", table)
	fmt.Fprintf(&b, "table inet %s {\n", table)
	fmt.Fprintf(&b, "\tchain postrouting {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n")
	if len(v4) > 0 {
		fmt.Fprintf(&b, "\t\tiifname %s oifname != %s ip daddr { %s } masquerade\n", qi, qi, strings.Join(v4, ", "))
	}
	if len(v6) > 0 {
		fmt.Fprintf(&b, "\t\tiifname %s oifname != %s ip6 daddr { %s } masquerade\n", qi, qi, strings.Join(v6, ", "))
	}
	fmt.Fprintf(&b, "\t}\n}\n")
	return b.String()
}

// ExitNodeTable is the table of an exit node (default instance).
const ExitNodeTable = "warrener_exitnode"

// ExitNodeInput is everything an exit node's table depends on.
type ExitNodeInput struct {
	Table     string // default ExitNodeTable
	Interface string // the WireGuard interface (wrn0)
	Device    string // the GRE device (wrxe0)
	// Egress is the only interface the tunnel's traffic may leave through ("" = any but the tunnels).
	Egress string
}

// RenderExitNode renders `table inet warrener_exitnode`: traffic from the GRE device may only leave through the
// egress (masqueraded there), the rest is rejected (fail closed: a VPN that is down does not leak through the
// host's other uplink); replies come back; DNS on the GRE device is answered by the forwarder; MSS clamping.
func RenderExitNode(in ExitNodeInput) string {
	table := in.Table
	if table == "" {
		table = ExitNodeTable
	}
	iface := in.Interface
	if iface == "" {
		iface = netmap.DefaultInterface
	}
	qi, qd := quote(iface), quote(in.Device)
	out := "oifname " + quote(in.Egress)
	if in.Egress == "" {
		out = fmt.Sprintf("oifname != { %s, %s }", qi, qd)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# generated by wrn — do not edit\n")
	fmt.Fprintf(&b, "table inet %s\n", table)
	fmt.Fprintf(&b, "delete table inet %s\n", table)
	fmt.Fprintf(&b, "table inet %s {\n", table)
	fmt.Fprintf(&b, "\tchain input {\n\t\ttype filter hook input priority 0; policy accept;\n")
	fmt.Fprintf(&b, "\t\tiifname %s ct state established,related accept\n", qd)
	fmt.Fprintf(&b, "\t\tiifname %s meta l4proto { icmp, ipv6-icmp } accept\n", qd)
	fmt.Fprintf(&b, "\t\tiifname %s udp dport 53 accept\n", qd)
	fmt.Fprintf(&b, "\t\tiifname %s tcp dport 53 accept\n", qd)
	fmt.Fprintf(&b, "\t\tiifname %s drop\n\t}\n", qd)
	fmt.Fprintf(&b, "\tchain forward {\n\t\ttype filter hook forward priority 0; policy accept;\n")
	fmt.Fprintf(&b, "\t\tiifname %s %s accept\n", qd, out)
	fmt.Fprintf(&b, "\t\tiifname %s reject with icmpx admin-prohibited\n", qd)
	fmt.Fprintf(&b, "\t\toifname %s ct state established,related accept\n", qd)
	fmt.Fprintf(&b, "\t\toifname %s drop\n\t}\n", qd)
	fmt.Fprintf(&b, "\tchain clamp {\n\t\ttype filter hook forward priority mangle; policy accept;\n")
	fmt.Fprintf(&b, "\t\toifname %s tcp flags syn tcp option maxseg size set rt mtu\n\t}\n", qd)
	fmt.Fprintf(&b, "\tchain postrouting {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n")
	fmt.Fprintf(&b, "\t\tiifname %s %s masquerade\n\t}\n}\n", qd, out)
	return b.String()
}
