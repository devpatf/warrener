package wg

import (
	"hash/fnv"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"sync/atomic"
)

// transportMark is the fwmark http.DefaultTransport's connections carry (MarkDefaultTransport, Linux); 0 = none.
// It is set only while a full tunnel is on: other software on the host may route marked packets its own way
// (a transparent proxy matching single mark bits, for example), so the daemon's connections stay unmarked otherwise.
var transportMark, transportMarkWant atomic.Uint32

// SetTransportMarking switches the marking of the daemon's own connections on (while routing all traffic) or off.
// Idle connections are closed on a change, so none keeps a path chosen under the other setting.
func SetTransportMarking(on bool) {
	var m uint32
	if on {
		m = transportMarkWant.Load()
	}
	if transportMark.Swap(m) != m {
		if t, ok := http.DefaultTransport.(*http.Transport); ok {
			t.CloseIdleConnections()
		}
	}
}

// FullTunnel is implemented by a Host that can route all traffic through the tunnel (contracts §4, Routing all
// traffic): the default route goes through name while the tunnel's own UDP packets to the gateway keep using the
// host's real uplink and directly connected LANs stay local.
type FullTunnel interface {
	// FullTunnelRoutes are the routes the full tunnel needs in the main routing table; they are installed with the
	// spec's routes (Windows: the default routes, macOS: the two halves of each family). Linux uses its own table
	// and returns none.
	FullTunnelRoutes(ipv6 bool) []netip.Prefix
	// SetFullTunnel turns the rest on (cfg.On) or off: Linux fwmark, table and rules; Windows interface metric and
	// socket binding; macOS the host route to the gateway endpoint. Off is idempotent and safe on a missing link.
	SetFullTunnel(name string, cfg FullTunnelConfig) error
}

// FullTunnelConfig is the desired full-tunnel state of an interface.
type FullTunnelConfig struct {
	On bool
	// Endpoint is the gateway's address (macOS keeps a host route to it outside the tunnel).
	Endpoint netip.Addr
	// IPv6 also routes IPv6 (false on IPv4-only hosts).
	IPv6 bool
}

// DefaultRoutes are the IPv4 (and IPv6) default routes.
func DefaultRoutes(ipv6 bool) []netip.Prefix {
	out := []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")}
	if ipv6 {
		out = append(out, netip.MustParsePrefix("::/0"))
	}
	return out
}

// HalfRoutes cover everything with two routes per family that are more specific than any default route.
func HalfRoutes(ipv6 bool) []netip.Prefix {
	out := []netip.Prefix{netip.MustParsePrefix("0.0.0.0/1"), netip.MustParsePrefix("128.0.0.0/1")}
	if ipv6 {
		out = append(out, netip.MustParsePrefix("::/1"), netip.MustParsePrefix("8000::/1"))
	}
	return out
}

// IsFullTunnelRoute reports whether p is one of the default or half routes: they overlap everything, so the
// local-subnet and overlay-conflict filters must not see them (and other instances must not count them).
func IsFullTunnelRoute(p netip.Prefix) bool {
	return p.Bits() <= 1
}

func fnv32a(s string) uint32 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(s))
	return h.Sum32()
}

// FullTunnelMark is the fwmark (and routing table) of a full tunnel on Linux, stable per interface name. The per-
// interface part stays in the low 11 bits: other software tests single mark bits (a transparent proxy on 0x800,
// kube-proxy on 0x4000/0x8000, …) and would otherwise take the tunnel's own packets. $WARRENER_FWMARK overrides it
// (decimal or 0x hex, not 0) for hosts where it still collides.
func FullTunnelMark(iface string) uint32 {
	if v := os.Getenv("WARRENER_FWMARK"); v != "" {
		if m, err := strconv.ParseUint(v, 0, 32); err == nil && m != 0 {
			return uint32(m)
		}
	}
	return 0x57520000 | fnv32a(iface)&0x07ff
}

// FullTunnelRulePriority is the priority of the first of the two policy-routing rules on Linux.
func FullTunnelRulePriority(iface string) int {
	return 5200 + int(fnv32a(iface)%400)*2
}
