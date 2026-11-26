// Package wg manages the WireGuard interface: link, addresses, routes and the
// device configuration. The OS is abstracted behind Host so the reconcile
// logic is unit-tested without root; host_linux.go is the real implementation
// (netlink + wgctrl, falling back to userspace wireguard-go).
package wg

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"syscall"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// Host is the OS layer used by Apply.
type Host interface {
	// EnsureLink creates the WireGuard interface if missing, sets the MTU and
	// brings it up. It reports whether a userspace device is used.
	EnsureLink(name string, mtu int) (userspace bool, err error)
	DeleteLink(name string) error
	Addresses(name string) ([]netip.Prefix, error)
	AddAddress(name string, p netip.Prefix) error
	DelAddress(name string, p netip.Prefix) error
	// Routes lists the routes on name that Warrener owns.
	Routes(name string) ([]netip.Prefix, error)
	AddRoute(name string, p netip.Prefix) error
	DelRoute(name string, p netip.Prefix) error
	// LocalSubnets lists directly connected subnets on other interfaces.
	LocalSubnets(exclude string) ([]netip.Prefix, error)
	// Tunnels lists the other WireGuard interfaces (other wrn instances, wg-quick, …) with the prefixes
	// they own: their addresses (as networks) and every route in the main table through them.
	Tunnels(exclude string) ([]Tunnel, error)
	Device(name string) (*wgtypes.Device, error)
	ConfigureDevice(name string, cfg wgtypes.Config) error
}

// IPv6Prober is optionally implemented by a Host: IPv6Disabled reports that IPv6 is
// unavailable on the interface (e.g. net.ipv6.conf.*.disable_ipv6=1, or the kernel booted
// with ipv6.disable=1). Apply then configures only IPv4 addresses and routes.
type IPv6Prober interface {
	IPv6Disabled(name string) bool
}

// ipv6Unavailable reports whether err from adding an IPv6 address means IPv6 is off on
// the interface (the kernel answers EACCES when disable_ipv6=1, EADDRNOTAVAIL/EAFNOSUPPORT
// without IPv6 support).
func ipv6Unavailable(err error) bool {
	return errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.EAFNOSUPPORT)
}

func only4(ps []netip.Prefix) []netip.Prefix {
	var out []netip.Prefix
	for _, p := range ps {
		if p.Addr().Unmap().Is4() {
			out = append(out, p)
		}
	}
	return out
}

// PeerSpec is the desired configuration of one WireGuard peer.
type PeerSpec struct {
	PublicKey  wgtypes.Key
	Endpoint   *net.UDPAddr // nil = don't set (gateway side, roaming)
	Keepalive  time.Duration
	AllowedIPs []netip.Prefix
}

// Spec is the desired interface state.
type Spec struct {
	Name       string
	MTU        int
	PrivateKey wgtypes.Key
	ListenPort int // 0 = random/unchanged
	Addresses  []netip.Prefix
	Peers      []PeerSpec
	Routes     []netip.Prefix
}

// Result summarises what Apply changed.
type Result struct {
	Userspace     bool
	AddedAddrs    []netip.Prefix
	RemovedAddrs  []netip.Prefix
	AddedRoutes   []netip.Prefix
	RemovedRoutes []netip.Prefix
	PeerChanges   int
	DeviceChanged bool
	// IPv4Only: IPv6 is disabled on this host/interface, so IPv6 addresses and routes of
	// the spec were skipped (WireGuard allowedIPs are kept; they are harmless).
	IPv4Only bool
}

// Changed reports whether anything was modified.
func (r Result) Changed() bool {
	return len(r.AddedAddrs)+len(r.RemovedAddrs)+len(r.AddedRoutes)+len(r.RemovedRoutes)+r.PeerChanges > 0 || r.DeviceChanged
}

// Apply reconciles the host with spec idempotently.
func Apply(h Host, spec Spec) (Result, error) {
	var res Result
	us, err := h.EnsureLink(spec.Name, spec.MTU)
	if err != nil {
		return res, fmt.Errorf("ensure link %s: %w", spec.Name, err)
	}
	res.Userspace = us

	// Device first: peers must exist before routes point at the interface.
	dev, err := h.Device(spec.Name)
	if err != nil {
		return res, fmt.Errorf("read device %s: %w", spec.Name, err)
	}
	cfg, changed := PlanDevice(dev, spec)
	if changed {
		if err := h.ConfigureDevice(spec.Name, cfg); err != nil {
			return res, fmt.Errorf("configure device %s: %w", spec.Name, err)
		}
		res.DeviceChanged = true
		res.PeerChanges = len(cfg.Peers)
	}

	if p, ok := h.(IPv6Prober); ok && p.IPv6Disabled(spec.Name) {
		res.IPv4Only = true
	}
	want := spec.Addresses
	if res.IPv4Only {
		want = only4(want)
	}
	cur, err := h.Addresses(spec.Name)
	if err != nil {
		return res, err
	}
	add, del := Diff(cur, want)
	for _, p := range del {
		if err := h.DelAddress(spec.Name, p); err != nil {
			return res, fmt.Errorf("remove address %s: %w", p, err)
		}
		res.RemovedAddrs = append(res.RemovedAddrs, p)
	}
	for _, p := range add {
		if res.IPv4Only && p.Addr().Is6() {
			continue
		}
		if err := h.AddAddress(spec.Name, p); err != nil {
			if p.Addr().Is6() && ipv6Unavailable(err) {
				res.IPv4Only = true // the probe missed it; the kernel refused IPv6 here
				continue
			}
			return res, fmt.Errorf("add address %s: %w", p, err)
		}
		res.AddedAddrs = append(res.AddedAddrs, p)
	}

	wantR := spec.Routes
	if res.IPv4Only {
		wantR = only4(wantR)
	}
	curR, err := h.Routes(spec.Name)
	if err != nil {
		return res, err
	}
	addR, delR := Diff(curR, wantR)
	for _, p := range delR {
		if err := h.DelRoute(spec.Name, p); err != nil {
			return res, fmt.Errorf("remove route %s: %w", p, err)
		}
		res.RemovedRoutes = append(res.RemovedRoutes, p)
	}
	var errs []error
	for _, p := range addR {
		if err := h.AddRoute(spec.Name, p); err != nil {
			errs = append(errs, fmt.Errorf("add route %s: %w", p, err))
			continue
		}
		res.AddedRoutes = append(res.AddedRoutes, p)
	}
	return res, errors.Join(errs...)
}

// Diff returns the prefixes to add and to remove to turn cur into want.
// IPv6 link-local entries in cur are never removed.
func Diff(cur, want []netip.Prefix) (add, del []netip.Prefix) {
	have := map[netip.Prefix]bool{}
	for _, p := range cur {
		have[p] = true
	}
	wantSet := map[netip.Prefix]bool{}
	for _, p := range want {
		if wantSet[p] {
			continue
		}
		wantSet[p] = true
		if !have[p] {
			add = append(add, p)
		}
	}
	for _, p := range cur {
		if !wantSet[p] && !p.Addr().IsLinkLocalUnicast() {
			del = append(del, p)
		}
	}
	sortPrefixes(add)
	sortPrefixes(del)
	return add, del
}

func sortPrefixes(ps []netip.Prefix) {
	slices.SortFunc(ps, func(a, b netip.Prefix) int {
		if c := a.Addr().Compare(b.Addr()); c != 0 {
			return c
		}
		return a.Bits() - b.Bits()
	})
}

// PlanDevice computes the minimal wgtypes.Config that turns dev into spec.
// dev may be nil (fresh device). Existing peers are updated in place so
// running sessions (handshakes) survive unrelated map changes.
func PlanDevice(dev *wgtypes.Device, spec Spec) (wgtypes.Config, bool) {
	var cfg wgtypes.Config
	changed := false
	if dev == nil || dev.PrivateKey != spec.PrivateKey {
		k := spec.PrivateKey
		cfg.PrivateKey = &k
		changed = true
	}
	if spec.ListenPort != 0 && (dev == nil || dev.ListenPort != spec.ListenPort) {
		lp := spec.ListenPort
		cfg.ListenPort = &lp
		changed = true
	}
	var cur []wgtypes.Peer
	if dev != nil {
		cur = dev.Peers
	}
	cfg.Peers = PlanPeers(cur, spec.Peers)
	if len(cfg.Peers) > 0 {
		changed = true
	}
	return cfg, changed
}

// PlanPeers diffs the current device peers against the desired ones.
func PlanPeers(cur []wgtypes.Peer, want []PeerSpec) []wgtypes.PeerConfig {
	byKey := map[wgtypes.Key]wgtypes.Peer{}
	for _, p := range cur {
		byKey[p.PublicKey] = p
	}
	wanted := map[wgtypes.Key]bool{}
	var out []wgtypes.PeerConfig
	for _, w := range want {
		if wanted[w.PublicKey] {
			continue
		}
		wanted[w.PublicKey] = true
		allowed := toIPNets(w.AllowedIPs)
		c, ok := byKey[w.PublicKey]
		if !ok {
			pc := wgtypes.PeerConfig{PublicKey: w.PublicKey, ReplaceAllowedIPs: true, AllowedIPs: allowed, Endpoint: w.Endpoint}
			if w.Keepalive > 0 {
				ka := w.Keepalive
				pc.PersistentKeepaliveInterval = &ka
			}
			out = append(out, pc)
			continue
		}
		pc := wgtypes.PeerConfig{PublicKey: w.PublicKey, UpdateOnly: true}
		dirty := false
		if !samePrefixSet(fromIPNets(c.AllowedIPs), w.AllowedIPs) {
			pc.ReplaceAllowedIPs = true
			pc.AllowedIPs = allowed
			dirty = true
		}
		if w.Endpoint != nil && (c.Endpoint == nil || !c.Endpoint.IP.Equal(w.Endpoint.IP) || c.Endpoint.Port != w.Endpoint.Port) {
			pc.Endpoint = w.Endpoint
			dirty = true
		}
		if c.PersistentKeepaliveInterval != w.Keepalive {
			ka := w.Keepalive
			pc.PersistentKeepaliveInterval = &ka
			dirty = true
		}
		if dirty {
			out = append(out, pc)
		}
	}
	for _, c := range cur {
		if !wanted[c.PublicKey] {
			out = append(out, wgtypes.PeerConfig{PublicKey: c.PublicKey, Remove: true})
		}
	}
	return out
}

func toIPNets(ps []netip.Prefix) []net.IPNet {
	out := make([]net.IPNet, 0, len(ps))
	for _, p := range ps {
		p = p.Masked()
		out = append(out, net.IPNet{IP: net.IP(p.Addr().AsSlice()), Mask: net.CIDRMask(p.Bits(), p.Addr().BitLen())})
	}
	return out
}

func fromIPNets(ns []net.IPNet) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(ns))
	for _, n := range ns {
		a, ok := netip.AddrFromSlice(n.IP)
		if !ok {
			continue
		}
		ones, _ := n.Mask.Size()
		out = append(out, netip.PrefixFrom(a.Unmap(), ones).Masked())
	}
	return out
}

func samePrefixSet(a, b []netip.Prefix) bool {
	m := map[netip.Prefix]int{}
	for _, p := range a {
		m[p.Masked()] |= 1
	}
	for _, p := range b {
		m[p.Masked()] |= 2
	}
	for _, v := range m {
		if v != 3 {
			return false
		}
	}
	return true
}

// Overlaps reports whether two prefixes share any address.
func Overlaps(a, b netip.Prefix) bool {
	return a.Addr().Is4() == b.Addr().Is4() && a.Overlaps(b)
}

// FilterLocalOverlap removes the prefixes that overlap one of local.
func FilterLocalOverlap(ps, local []netip.Prefix) (keep, skipped []netip.Prefix) {
	for _, p := range ps {
		hit := false
		for _, l := range local {
			if Overlaps(p, l) {
				hit = true
				break
			}
		}
		if hit {
			skipped = append(skipped, p)
		} else {
			keep = append(keep, p)
		}
	}
	return keep, skipped
}

// RoutesOutsideAddresses returns ps without those covered by the on-link
// prefix of one of the interface addresses (the kernel adds those itself).
func RoutesOutsideAddresses(ps, addrs []netip.Prefix) []netip.Prefix {
	var out []netip.Prefix
	seen := map[netip.Prefix]bool{}
	for _, p := range ps {
		p = p.Masked()
		if seen[p] {
			continue
		}
		seen[p] = true
		covered := false
		for _, a := range addrs {
			on := a.Masked()
			if on.Addr().Is4() == p.Addr().Is4() && on.Bits() <= p.Bits() && on.Contains(p.Addr()) && on.Bits() < on.Addr().BitLen() {
				covered = true
				break
			}
		}
		if !covered {
			out = append(out, p)
		}
	}
	sortPrefixes(out)
	return out
}

// ParseKey parses a base64 WireGuard key.
func ParseKey(s string) (wgtypes.Key, error) { return wgtypes.ParseKey(s) }

// Tunnel is another WireGuard interface on the host and what it routes.
type Tunnel struct {
	Name     string
	Prefixes []netip.Prefix
}

// Conflict is a prefix that another tunnel already owns.
type Conflict struct {
	Prefix netip.Prefix // ours
	Tunnel string       // the other interface
	Owned  netip.Prefix // its overlapping prefix
}

func (c Conflict) String() string {
	return fmt.Sprintf("%s overlaps %s on %s", c.Prefix, c.Owned, c.Tunnel)
}

// Conflicts returns, per prefix in want, the first tunnel prefix it overlaps (in want order).
func Conflicts(want []netip.Prefix, tunnels []Tunnel) []Conflict {
	var out []Conflict
	for _, p := range want {
	next:
		for _, t := range tunnels {
			for _, o := range t.Prefixes {
				if Overlaps(p, o) {
					out = append(out, Conflict{Prefix: p, Tunnel: t.Name, Owned: o})
					break next
				}
			}
		}
	}
	return out
}

// OverlayCheck decides what a new apply may take: prefixes the interface already has stay (first come,
// first served, so a running tunnel never gives way to a later one); new addresses that collide with
// another tunnel make the apply fail; new routes that collide are dropped.
type OverlayCheck struct {
	AddrConflicts  []Conflict
	RouteConflicts []Conflict
	Routes         []netip.Prefix // routes to install
}

// CheckOverlay applies the rules above. curAddrs/curRoutes are what iface has now (empty if missing).
func CheckOverlay(addrs, routes, curAddrs, curRoutes []netip.Prefix, tunnels []Tunnel) OverlayCheck {
	have := map[netip.Prefix]bool{}
	for _, p := range curAddrs {
		have[p.Masked()] = true
	}
	for _, p := range curRoutes {
		have[p.Masked()] = true
	}
	var newAddrs []netip.Prefix
	for _, a := range addrs {
		if !have[a.Masked()] {
			newAddrs = append(newAddrs, a.Masked())
		}
	}
	res := OverlayCheck{AddrConflicts: Conflicts(newAddrs, tunnels)}
	for _, r := range routes {
		if have[r.Masked()] {
			res.Routes = append(res.Routes, r)
			continue
		}
		if c := Conflicts([]netip.Prefix{r}, tunnels); len(c) > 0 {
			res.RouteConflicts = append(res.RouteConflicts, c...)
			continue
		}
		res.Routes = append(res.Routes, r)
	}
	return res
}

// Err describes the conflicts for status and logs (nil without conflicts).
func (c OverlayCheck) Err() error {
	all := append(append([]Conflict(nil), c.AddrConflicts...), c.RouteConflicts...)
	if len(all) == 0 {
		return nil
	}
	parts := make([]string, 0, len(all))
	for _, x := range all {
		parts = append(parts, x.String())
	}
	verb := "not routed"
	if len(c.AddrConflicts) > 0 {
		verb = "tunnel not brought up"
	}
	return fmt.Errorf("%w (%s): %s — another WireGuard tunnel on this host already uses these addresses; "+
		"give the networks different address ranges", ErrOverlayConflict, verb, strings.Join(parts, "; "))
}

// ErrOverlayConflict marks an apply refused because of another tunnel's prefixes.
var ErrOverlayConflict = errors.New("overlay conflict")
