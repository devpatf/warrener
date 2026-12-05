// Package nrpt configures split DNS on Windows through the Name Resolution Policy Table: one rule per
// (up to 50) overlay DNS zones sends their names to the network's resolvers, everything else keeps
// using the system's DNS. It is the Windows counterpart of internal/resolved (systemd-resolved routing
// domains); rules are registry keys of the DNS Client service, tagged with a comment so a daemon only
// ever removes its own (also after a crash).
package nrpt

import (
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"
)

// maxNamesPerRule is the documented limit of names in one NRPT rule.
const maxNamesPerRule = 50

// Rule is one NRPT rule as written to the registry.
type Rule struct {
	Key     string   // subkey name, a GUID in braces like the rules Windows creates itself
	Names   []string // namespaces: ".example.lan" matches example.lan and every name below it
	Servers []string // DNS servers, joined with ";" in GenericDNSServers
	Comment string
}

// Comment tags every rule of the tunnel iface.
func Comment(iface string) string { return "Warrener " + iface }

// Rules builds the rules sending domains to servers (none without servers or domains). all adds the
// namespace "." (every name), for a tunnel that carries all traffic.
func Rules(iface string, servers, domains []string, all bool) []Rule {
	if len(servers) == 0 {
		return nil
	}
	var names []string
	for _, d := range domains {
		d = strings.ToLower(strings.Trim(strings.TrimPrefix(strings.TrimSpace(d), "~"), "."))
		if d == "" {
			continue
		}
		if n := "." + d; !slices.Contains(names, n) {
			names = append(names, n)
		}
	}
	if all {
		names = append(names, ".")
	}
	var out []Rule
	for i := 0; len(names) > 0; i++ {
		n := min(len(names), maxNamesPerRule)
		out = append(out, Rule{Key: ruleKey(iface, i), Names: names[:n:n], Servers: slices.Clone(servers), Comment: Comment(iface)})
		names = names[n:]
	}
	return out
}

// ruleKey is a stable GUID-shaped name per interface and rule index.
func ruleKey(iface string, i int) string {
	s := sha256.Sum256([]byte(fmt.Sprintf("Warrener NRPT rule v1\x00%s\x00%d", iface, i)))
	return fmt.Sprintf("{%x-%x-%x-%x-%x}", s[0:4], s[4:6], s[6:8], s[8:10], s[10:16])
}
