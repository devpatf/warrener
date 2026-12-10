//go:build linux

package wg

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
)

// SetGatewayExits implements Exits.
func (h *LinuxHost) SetGatewayExits(links []GRELink) error {
	want := map[string]GRELink{}
	for _, l := range links {
		want[l.Name] = l
	}
	var errs []error
	// Remove devices, tables and rules of slots no longer listed.
	all, err := netlink.LinkList()
	if err != nil {
		return err
	}
	for _, l := range all {
		name := l.Attrs().Name
		slot, ok := gatewaySlot(name)
		if !ok || l.Type() != "gre" {
			continue
		}
		if _, keep := want[name]; keep {
			continue
		}
		errs = append(errs, netlink.LinkDel(l), delTableRoutes(ExitMark(slot), nil))
	}
	rules4, err4 := netlink.RuleList(netlink.FAMILY_V4)
	rules6, _ := netlink.RuleList(netlink.FAMILY_V6)
	if err4 != nil {
		return err4
	}
	for _, r := range append(rules4, rules6...) {
		if r.Priority != ExitMarkPriority || r.Mark&ExitMarkMask != ExitMarkBase {
			continue
		}
		slot := int(r.Mark - ExitMarkBase)
		if _, keep := want[GatewayExitDevice(slot)]; keep && r.Table == int(r.Mark) {
			continue
		}
		rr := r
		if err := netlink.RuleDel(&rr); err != nil && !errors.Is(err, unix.ENOENT) {
			errs = append(errs, err)
		}
	}
	if len(links) == 0 {
		errs = append(errs, delExitSuppress(rules4), delExitSuppress(rules6))
		return errors.Join(errs...)
	}
	for _, l := range links {
		link, err := ensureGRE(l)
		if err != nil {
			errs = append(errs, fmt.Errorf("exit node %s: %w", l.Name, err))
			continue
		}
		mark := ExitMark(l.Slot)
		var keep []netip.Prefix
		for _, d := range []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")} {
			if d.Addr().Is6() && !l.Addr6.IsValid() {
				continue
			}
			r := &netlink.Route{LinkIndex: link.Attrs().Index, Dst: prefixToIPNet(d, true), Table: int(mark),
				Protocol: RouteProtocol, Scope: netlink.SCOPE_LINK}
			if err := netlink.RouteReplace(r); err != nil {
				errs = append(errs, fmt.Errorf("default route in table %d: %w", mark, err))
				continue
			}
			keep = append(keep, d)
		}
		errs = append(errs, delTableRoutes(mark, keep))
		for _, fam := range []int{netlink.FAMILY_V4, netlink.FAMILY_V6} {
			if fam == netlink.FAMILY_V6 && !l.Addr6.IsValid() {
				continue
			}
			errs = append(errs, ensureRule(fam, exitSuppressRule(fam), isExitSuppress), ensureRule(fam, exitMarkRule(fam, mark),
				func(r netlink.Rule) bool {
					return r.Priority == ExitMarkPriority && r.Mark == mark && r.Table == int(mark)
				}))
		}
	}
	return errors.Join(errs...)
}

func gatewaySlot(name string) (int, bool) {
	rest, ok := strings.CutPrefix(name, GatewayExitPrefix)
	if !ok || rest == "" {
		return 0, false
	}
	n, err := strconv.Atoi(rest)
	if err != nil || n < 0 || n > 255 {
		return 0, false
	}
	return n, true
}

func exitSuppressRule(fam int) *netlink.Rule {
	r := netlink.NewRule()
	mask := ExitMarkMask
	r.Family, r.Priority, r.Table, r.Mark, r.Mask, r.SuppressPrefixlen = fam, ExitSuppressPriority, unix.RT_TABLE_MAIN, ExitMarkBase, &mask, 0
	return r
}

func isExitSuppress(r netlink.Rule) bool {
	return r.Priority == ExitSuppressPriority && r.Table == unix.RT_TABLE_MAIN && r.Mark == ExitMarkBase
}

func exitMarkRule(fam int, mark uint32) *netlink.Rule {
	r := netlink.NewRule()
	r.Family, r.Priority, r.Table, r.Mark = fam, ExitMarkPriority, int(mark), mark
	return r
}

func delExitSuppress(rules []netlink.Rule) error {
	var errs []error
	for _, r := range rules {
		if isExitSuppress(r) {
			rr := r
			if err := netlink.RuleDel(&rr); err != nil && !errors.Is(err, unix.ENOENT) {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// ensureRule adds r unless a rule matching is exists.
func ensureRule(fam int, r *netlink.Rule, is func(netlink.Rule) bool) error {
	rules, err := netlink.RuleList(fam)
	if err != nil {
		if fam == netlink.FAMILY_V6 && errors.Is(err, unix.EAFNOSUPPORT) {
			return nil
		}
		return err
	}
	for _, x := range rules {
		if is(x) {
			return nil
		}
	}
	if err := netlink.RuleAdd(r); err != nil && !errors.Is(err, unix.EEXIST) {
		return fmt.Errorf("add rule priority %d: %w", r.Priority, err)
	}
	return nil
}

// ensureGRE creates or updates a GRE device (the kernel loads ip_gre on demand), its addresses and brings it up.
func ensureGRE(l GRELink) (netlink.Link, error) {
	want := &netlink.Gretun{LinkAttrs: netlink.LinkAttrs{Name: l.Name, MTU: l.MTU}, Local: net.IP(l.Local.AsSlice()),
		Remote: net.IP(l.Remote.AsSlice()), Ttl: 64, PMtuDisc: 1}
	cur, err := netlink.LinkByName(l.Name)
	if err == nil {
		g, ok := cur.(*netlink.Gretun)
		if !ok || !g.Local.Equal(want.Local) || !g.Remote.Equal(want.Remote) {
			if err := netlink.LinkDel(cur); err != nil {
				return nil, err
			}
			cur = nil
		}
	} else {
		cur = nil
	}
	if cur == nil {
		if err := netlink.LinkAdd(want); err != nil {
			return nil, fmt.Errorf("create GRE device %s (is the ip_gre module available?): %w", l.Name, err)
		}
		if cur, err = netlink.LinkByName(l.Name); err != nil {
			return nil, err
		}
	}
	if l.MTU > 0 && cur.Attrs().MTU != l.MTU {
		if err := netlink.LinkSetMTU(cur, l.MTU); err != nil {
			return nil, err
		}
	}
	pairs := [][2]netip.Addr{{l.Addr4, l.Peer4}}
	if l.Addr6.IsValid() && l.Peer6.IsValid() {
		pairs = append(pairs, [2]netip.Addr{l.Addr6, l.Peer6})
	}
	wantAddr := map[string]bool{}
	for _, p := range pairs {
		bits := p[0].BitLen()
		a := &netlink.Addr{IPNet: prefixToIPNet(netip.PrefixFrom(p[0], bits), false), Peer: prefixToIPNet(netip.PrefixFrom(p[1], bits), false)}
		if p[0].Is6() {
			a.Flags = unix.IFA_F_NODAD
		}
		wantAddr[p[0].String()] = true
		if err := netlink.AddrReplace(cur, a); err != nil {
			if p[0].Is6() && ipv6Unavailable(err) {
				continue
			}
			return nil, fmt.Errorf("address %s on %s: %w", p[0], l.Name, err)
		}
	}
	addrs, err := netlink.AddrList(cur, netlink.FAMILY_ALL)
	if err == nil {
		for _, a := range addrs {
			ip, _ := netip.AddrFromSlice(a.IP)
			if ip.Is6() && ip.IsLinkLocalUnicast() {
				continue
			}
			if !wantAddr[ip.Unmap().String()] {
				aa := a
				_ = netlink.AddrDel(cur, &aa)
			}
		}
	}
	if cur.Attrs().Flags&net.FlagUp == 0 {
		if err := netlink.LinkSetUp(cur); err != nil {
			return nil, err
		}
	}
	return cur, nil
}

// SetExitNode implements Exits.
func (h *LinuxHost) SetExitNode(name string, l *GRELink) error {
	var errs []error
	var keep []netip.Prefix
	if l != nil {
		if _, err := ensureGRE(*l); err != nil {
			return err
		}
		// The transfer peer (replies into the tunnel) and the gateway (the tunnel's own packets) stay in the main
		// table even when a policy-routing VPN takes everything else.
		keep = append(keep, netip.PrefixFrom(l.Peer4, 32), netip.PrefixFrom(l.Remote, l.Remote.BitLen()))
		if l.Peer6.IsValid() && l.Addr6.IsValid() {
			keep = append(keep, netip.PrefixFrom(l.Peer6, 128))
		}
	} else if link, err := netlink.LinkByName(name); err == nil && link.Type() == "gre" {
		errs = append(errs, netlink.LinkDel(link))
	}
	for _, fam := range []int{netlink.FAMILY_V4, netlink.FAMILY_V6} {
		rules, err := netlink.RuleList(fam)
		if err != nil {
			if !errors.Is(err, unix.EAFNOSUPPORT) {
				errs = append(errs, err)
			}
			continue
		}
		have := map[netip.Prefix]bool{}
		for _, r := range rules {
			p, ok := exitNodeRuleDst(r)
			if !ok {
				continue
			}
			if containsPrefix(keep, p) {
				have[p] = true
				continue
			}
			rr := r
			if err := netlink.RuleDel(&rr); err != nil && !errors.Is(err, unix.ENOENT) {
				errs = append(errs, err)
			}
		}
		for _, p := range keep {
			if (fam == netlink.FAMILY_V6) != p.Addr().Is6() || have[p] {
				continue
			}
			r := netlink.NewRule()
			r.Family, r.Priority, r.Table, r.Dst = fam, ExitNodeRulePriority, unix.RT_TABLE_MAIN, prefixToIPNet(p, true)
			r.Protocol = uint8(RouteProtocol)
			if err := netlink.RuleAdd(r); err != nil && !errors.Is(err, unix.EEXIST) {
				errs = append(errs, fmt.Errorf("add rule to %s lookup main: %w", p, err))
			}
		}
	}
	return errors.Join(errs...)
}

// exitNodeRuleDst recognises the exit node's rules: priority ExitNodeRulePriority, main table, and our protocol
// or a destination in the transfer networks.
func exitNodeRuleDst(r netlink.Rule) (netip.Prefix, bool) {
	if r.Priority != ExitNodeRulePriority || r.Table != unix.RT_TABLE_MAIN || r.Dst == nil {
		return netip.Prefix{}, false
	}
	p, ok := ipnetToPrefix(r.Dst, true)
	if !ok || !(r.Protocol == uint8(RouteProtocol) || ExitTransfer4.Contains(p.Addr()) || ExitTransfer6.Contains(p.Addr())) {
		return netip.Prefix{}, false
	}
	return p, true
}

// EgressUp implements Exits.
func (h *LinuxHost) EgressUp(iface string) bool {
	if iface == "" {
		for _, fam := range []int{netlink.FAMILY_V4, netlink.FAMILY_V6} {
			rs, err := netlink.RouteListFiltered(fam, &netlink.Route{Table: unix.RT_TABLE_MAIN}, netlink.RT_FILTER_TABLE)
			if err != nil {
				continue
			}
			for _, r := range rs {
				if r.Dst == nil || r.Dst.IP.IsUnspecified() {
					return true
				}
			}
		}
		return false
	}
	l, err := netlink.LinkByName(iface)
	if err != nil {
		return false
	}
	a := l.Attrs()
	return a.Flags&net.FlagUp != 0 && (a.OperState == netlink.OperUp || a.OperState == netlink.OperUnknown)
}
