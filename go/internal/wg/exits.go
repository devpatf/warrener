package wg

import (
	"fmt"
	"net/netip"
	"strings"
)

// Exit nodes (contracts §4, Exits / Exit node): the gateway steers chosen traffic into a GRE tunnel per exit node,
// inside the WireGuard overlay; the exit node sends it out of its own uplink.

// GRELink is one GRE tunnel of the exit-node feature.
type GRELink struct {
	Name string
	// Local and Remote are the outer (overlay IPv4) addresses.
	Local, Remote netip.Addr
	MTU           int
	// Addr4/Peer4 and Addr6/Peer6 are the point-to-point transfer addresses (Addr6 invalid: IPv4 only).
	Addr4, Peer4 netip.Addr
	Addr6, Peer6 netip.Addr
	// Slot numbers the gateway's mark, routing table and device (gateway side only).
	Slot int
}

// Exits is implemented by a Host that can carry exit-node traffic (Linux).
type Exits interface {
	// SetGatewayExits makes the gateway's GRE devices (wrx<slot>), their routing tables and the fwmark rules
	// match links; links of slots no longer listed are removed. Empty links remove everything.
	SetGatewayExits(links []GRELink) error
	// SetExitNode creates or updates an exit node's GRE device and the rules that keep the transfer addresses in
	// the main table (priority ExitNodeRulePriority); nil removes the device named name and those rules.
	SetExitNode(name string, link *GRELink) error
	// EgressUp reports whether iface exists and is up; with iface "" whether a default route exists.
	EgressUp(iface string) bool
}

// Gateway-side constants (contracts §4 Exits).
const (
	// ExitMarkBase is the fwmark (and routing table) of slot 0; slot s uses ExitMarkBase+s.
	ExitMarkBase uint32 = 0x57580000
	// ExitMarkMask selects the exit marks.
	ExitMarkMask uint32 = 0xffffff00
	// ExitSuppressPriority holds `fwmark base/mask lookup main suppress_prefixlength 0`.
	ExitSuppressPriority = 5100
	// ExitMarkPriority holds `fwmark base+slot lookup base+slot`.
	ExitMarkPriority = 5101
	// ExitNodeRulePriority holds the exit node's `to <transfer peer> lookup main` rules; below the rules
	// policy-routing VPNs use (e.g. 10), so the replies stay in the GRE tunnel.
	ExitNodeRulePriority = 5
	// GatewayExitPrefix names the gateway's GRE devices: wrx<slot>.
	GatewayExitPrefix = "wrx"
)

// Transfer networks: no address in them is ever routed anywhere else.
var (
	ExitTransfer4 = netip.MustParsePrefix("169.254.83.0/24")
	ExitTransfer6 = netip.MustParsePrefix("fdc8:1f7e:2bd4:83::/64")
)

// ExitMark is the fwmark and routing table of a slot.
func ExitMark(slot int) uint32 { return ExitMarkBase + uint32(slot) }

// GatewayExitDevice names the gateway's GRE device of a slot.
func GatewayExitDevice(slot int) string { return fmt.Sprintf("%s%d", GatewayExitPrefix, slot) }

// ExitNodeDevice names an exit node's GRE device after its WireGuard interface: wrn0 → wrxe0, wrn-work → wrxe-work.
func ExitNodeDevice(iface string) string {
	name := "wrxe" + strings.TrimPrefix(iface, "wrn")
	if len(name) > 15 {
		name = name[:15]
	}
	return name
}
