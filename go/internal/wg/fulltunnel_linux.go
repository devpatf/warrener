//go:build linux

package wg

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"syscall"
	"time"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// FullTunnelRoutes implements FullTunnel: Linux routes everything through its own table (SetFullTunnel), so the
// main table keeps only the overlay routes.
func (h *LinuxHost) FullTunnelRoutes(bool) []netip.Prefix { return nil }

// SetFullTunnel implements FullTunnel like wg-quick: the WireGuard device marks its own packets with M, table M
// sends everything else through the tunnel, and two rules put it in front of main without hiding main's more
// specific routes (LANs, other VPNs, the overlay routes):
//
//	P:   lookup main suppress_prefixlength 0
//	P+1: not fwmark M lookup M
func (h *LinuxHost) SetFullTunnel(name string, cfg FullTunnelConfig) error {
	mark := FullTunnelMark(name)
	prio := FullTunnelRulePriority(name)
	if !cfg.On {
		var errs []error
		for _, fam := range []int{netlink.FAMILY_V4, netlink.FAMILY_V6} {
			errs = append(errs, delRules(fam, prio, mark))
		}
		errs = append(errs, delTableRoutes(mark, nil))
		if _, err := netlink.LinkByName(name); err == nil {
			errs = append(errs, h.setMark(name, mark, false))
		}
		return errors.Join(errs...)
	}

	link, err := netlink.LinkByName(name)
	if err != nil {
		return err
	}
	if err := h.setMark(name, mark, true); err != nil {
		return fmt.Errorf("set fwmark: %w", err)
	}
	want := DefaultRoutes(cfg.IPv6)
	for _, p := range want {
		r := &netlink.Route{LinkIndex: link.Attrs().Index, Dst: prefixToIPNet(p, true), Table: int(mark),
			Protocol: RouteProtocol, Scope: netlink.SCOPE_LINK}
		if err := netlink.RouteReplace(r); err != nil {
			return fmt.Errorf("default route in table %d: %w", mark, err)
		}
	}
	if err := delTableRoutes(mark, want); err != nil {
		return err
	}
	for _, fam := range []int{netlink.FAMILY_V4, netlink.FAMILY_V6} {
		if fam == netlink.FAMILY_V6 && !cfg.IPv6 {
			if err := delRules(fam, prio, mark); err != nil {
				return err
			}
			continue
		}
		if err := ensureRules(fam, prio, mark); err != nil {
			return err
		}
	}
	return nil
}

// setMark sets the device's fwmark to mark (on) or clears it if it is ours (off).
func (h *LinuxHost) setMark(name string, mark uint32, on bool) error {
	c, err := h.wgc()
	if err != nil {
		return err
	}
	dev, err := c.Device(name)
	if err != nil {
		return err
	}
	want := 0
	if on {
		want = int(mark)
	} else if dev.FirewallMark != int(mark) {
		return nil // not ours to clear
	}
	if dev.FirewallMark == want {
		return nil
	}
	return c.ConfigureDevice(name, wgtypes.Config{FirewallMark: &want})
}

func suppressRule(fam, prio int) *netlink.Rule {
	r := netlink.NewRule()
	r.Family, r.Priority, r.Table, r.SuppressPrefixlen = fam, prio, unix.RT_TABLE_MAIN, 0
	return r
}

func markRule(fam, prio int, mark uint32) *netlink.Rule {
	r := netlink.NewRule()
	r.Family, r.Priority, r.Table, r.Mark, r.Invert = fam, prio+1, int(mark), mark, true
	return r
}

func isSuppress(r netlink.Rule, prio int) bool {
	return r.Priority == prio && r.Table == unix.RT_TABLE_MAIN && r.SuppressPrefixlen == 0
}

func isMarkRule(r netlink.Rule, prio int, mark uint32) bool {
	return r.Priority == prio+1 && r.Table == int(mark) && r.Mark == mark && r.Invert
}

func ensureRules(fam, prio int, mark uint32) error {
	rules, err := netlink.RuleList(fam)
	if err != nil {
		return err
	}
	var haveS, haveM bool
	for _, r := range rules {
		haveS = haveS || isSuppress(r, prio)
		haveM = haveM || isMarkRule(r, prio, mark)
	}
	// The suppress rule first: with only the mark rule in place, main's LAN routes would be hidden.
	if !haveS {
		if err := netlink.RuleAdd(suppressRule(fam, prio)); err != nil && !errors.Is(err, unix.EEXIST) {
			return fmt.Errorf("add rule suppress_prefixlength 0: %w", err)
		}
	}
	if !haveM {
		if err := netlink.RuleAdd(markRule(fam, prio, mark)); err != nil && !errors.Is(err, unix.EEXIST) {
			return fmt.Errorf("add rule not fwmark %#x: %w", mark, err)
		}
	}
	return nil
}

func delRules(fam, prio int, mark uint32) error {
	rules, err := netlink.RuleList(fam)
	if err != nil {
		if errors.Is(err, unix.EAFNOSUPPORT) {
			return nil
		}
		return err
	}
	var errs []error
	for _, r := range rules {
		if isMarkRule(r, prio, mark) || isSuppress(r, prio) {
			rr := r
			if err := netlink.RuleDel(&rr); err != nil && !errors.Is(err, unix.ENOENT) {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// delTableRoutes removes Warrener's routes in table mark except keep.
func delTableRoutes(mark uint32, keep []netip.Prefix) error {
	rs, err := netlink.RouteListFiltered(netlink.FAMILY_ALL, &netlink.Route{Table: int(mark), Protocol: RouteProtocol},
		netlink.RT_FILTER_TABLE|netlink.RT_FILTER_PROTOCOL)
	if err != nil {
		return err
	}
	var errs []error
	for _, r := range rs {
		p := netip.PrefixFrom(netip.IPv4Unspecified(), 0)
		if r.Dst != nil {
			if q, ok := ipnetToPrefix(r.Dst, true); ok {
				p = q
			}
		} else if r.Family == netlink.FAMILY_V6 {
			p = netip.PrefixFrom(netip.IPv6Unspecified(), 0)
		}
		if containsPrefix(keep, p) {
			continue
		}
		rr := r
		if err := netlink.RouteDel(&rr); err != nil && !errors.Is(err, unix.ESRCH) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func containsPrefix(ps []netip.Prefix, p netip.Prefix) bool {
	for _, q := range ps {
		if q.Masked() == p.Masked() {
			return true
		}
	}
	return false
}

// MarkDefaultTransport makes connections of http.DefaultTransport carry fwmark mark while SetTransportMarking is on,
// so the `not fwmark M lookup M` rule of a full tunnel sends them through the main table (the host's uplink).
func MarkDefaultTransport(mark uint32) {
	t, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return
	}
	transportMarkWant.Store(mark)
	d := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second,
		Control: func(_, _ string, c syscall.RawConn) error {
			m := transportMark.Load()
			if m == 0 {
				return nil
			}
			var serr error
			if err := c.Control(func(fd uintptr) {
				serr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_MARK, int(m))
			}); err != nil {
				return err
			}
			return serr
		}}
	t.DialContext = d.DialContext
}
