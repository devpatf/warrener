package wg

import (
	"net/netip"
	"strconv"
)

// Commands the macOS host runs (ifconfig(8), route(8)), built here so they are unit-tested on any OS.
// utun interfaces are point-to-point: IPv4 addresses need a destination, which is the address itself
// (like wg-quick on macOS).

func macAddAddrArgs(ifname string, p netip.Prefix) []string {
	if p.Addr().Is4() {
		return []string{"ifconfig", ifname, "inet", p.String(), p.Addr().String(), "alias"}
	}
	return []string{"ifconfig", ifname, "inet6", p.String(), "alias"}
}

func macDelAddrArgs(ifname string, p netip.Prefix) []string {
	if p.Addr().Is4() {
		return []string{"ifconfig", ifname, "inet", p.Addr().String(), "-alias"}
	}
	return []string{"ifconfig", ifname, "inet6", p.Addr().String(), "-alias"}
}

func macRouteArgs(op, ifname string, p netip.Prefix) []string {
	fam := "-inet"
	if p.Addr().Is6() {
		fam = "-inet6"
	}
	return []string{"route", "-q", "-n", op, fam, p.Masked().String(), "-interface", ifname}
}

func macMTUArgs(ifname string, mtu int) []string {
	return []string{"ifconfig", ifname, "mtu", strconv.Itoa(mtu), "up"}
}

// macDefault is the uplink a full tunnel must keep its endpoint route on: the first default route of
// `netstat -rn -f inet|inet6` that does not go through ifname or another tunnel.
type macDefault struct {
	Gateway string // router address, or "" for an interface route (link#N)
	Netif   string
}

// parseMacDefault reads netstat -rn output (Destination Gateway Flags Netif [Expire]).
func parseMacDefault(out, ifname string) (macDefault, bool) {
	for _, line := range splitLines(out) {
		f := fields(line)
		if len(f) < 4 || f[0] != "default" {
			continue
		}
		netif := f[3]
		if netif == ifname || hasAnyPrefix(netif, "utun", "ipsec") {
			continue
		}
		gw := f[1]
		if hasAnyPrefix(gw, "link#") {
			gw = ""
		}
		return macDefault{Gateway: gw, Netif: netif}, true
	}
	return macDefault{}, false
}

// macHostRouteArgs adds/deletes the host route to the gateway endpoint ep through the uplink.
func macHostRouteArgs(op string, ep netip.Addr, via macDefault) []string {
	fam, host := "-inet", netip.PrefixFrom(ep, 32)
	if ep.Is6() {
		fam, host = "-inet6", netip.PrefixFrom(ep, 128)
	}
	args := []string{"route", "-q", "-n", op, fam, host.String()}
	if op == "delete" {
		return args
	}
	if via.Gateway != "" {
		return append(args, via.Gateway)
	}
	return append(args, "-interface", via.Netif)
}

func splitLines(s string) []string {
	var out []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			out = append(out, s[start:i])
			start = i + 1
		}
	}
	if start < len(s) {
		out = append(out, s[start:])
	}
	return out
}

func fields(s string) []string {
	var out []string
	start := -1
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == ' ' || s[i] == '\t' {
			if start >= 0 {
				out = append(out, s[start:i])
				start = -1
			}
		} else if start < 0 {
			start = i
		}
	}
	return out
}

func hasAnyPrefix(s string, ps ...string) bool {
	for _, p := range ps {
		if len(s) >= len(p) && s[:len(p)] == p {
			return true
		}
	}
	return false
}
