//go:build linux

package wg

import (
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/ipc"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/wgctrl"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// RouteProtocol marks routes installed by Warrener ("wrn"); only routes with
// this protocol are ever removed.
const RouteProtocol netlink.RouteProtocol = 157

// LinuxHost implements Host with netlink and wgctrl.
type LinuxHost struct {
	// ForceUserspace skips the kernel module and uses wireguard-go.
	ForceUserspace bool
	Log            *slog.Logger

	mu     sync.Mutex
	client *wgctrl.Client
	us     map[string]*userspaceDev
}

type userspaceDev struct {
	dev  *device.Device
	uapi net.Listener
}

// NewLinuxHost returns the real OS layer.
func NewLinuxHost(log *slog.Logger) *LinuxHost {
	if log == nil {
		log = slog.Default()
	}
	return &LinuxHost{Log: log, us: map[string]*userspaceDev{}}
}

func (h *LinuxHost) wgc() (*wgctrl.Client, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.client != nil {
		return h.client, nil
	}
	c, err := wgctrl.New()
	if err != nil {
		return nil, err
	}
	h.client = c
	return c, nil
}

// Close releases the wgctrl client and userspace devices.
func (h *LinuxHost) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for name, u := range h.us {
		u.uapi.Close()
		u.dev.Close()
		delete(h.us, name)
	}
	if h.client != nil {
		h.client.Close()
		h.client = nil
	}
}

// EnsureLink implements Host.
func (h *LinuxHost) EnsureLink(name string, mtu int) (bool, error) {
	if mtu <= 0 {
		mtu = 1420
	}
	h.mu.Lock()
	_, isUS := h.us[name]
	h.mu.Unlock()

	link, err := netlink.LinkByName(name)
	if err != nil {
		var nf netlink.LinkNotFoundError
		if !errors.As(err, &nf) {
			return false, err
		}
		if !h.ForceUserspace {
			attrs := netlink.NewLinkAttrs()
			attrs.Name = name
			attrs.MTU = mtu
			err = netlink.LinkAdd(&netlink.Wireguard{LinkAttrs: attrs})
			if err == nil {
				link, err = netlink.LinkByName(name)
			} else {
				h.Log.Warn("kernel wireguard unavailable, falling back to userspace wireguard-go", "err", err)
			}
		}
		if h.ForceUserspace || err != nil {
			if err := h.createUserspace(name, mtu); err != nil {
				return false, fmt.Errorf("userspace wireguard: %w", err)
			}
			isUS = true
			link, err = netlink.LinkByName(name)
		}
		if err != nil {
			return isUS, err
		}
	}
	if link.Attrs().MTU != mtu {
		if err := netlink.LinkSetMTU(link, mtu); err != nil {
			return isUS, fmt.Errorf("set mtu: %w", err)
		}
	}
	if link.Attrs().Flags&net.FlagUp == 0 {
		if err := netlink.LinkSetUp(link); err != nil {
			return isUS, fmt.Errorf("link up: %w", err)
		}
	}
	return isUS, nil
}

func (h *LinuxHost) createUserspace(name string, mtu int) error {
	tdev, err := tun.CreateTUN(name, mtu)
	if err != nil {
		return err
	}
	logger := &device.Logger{
		Verbosef: func(string, ...any) {},
		Errorf:   func(f string, a ...any) { h.Log.Error("wireguard-go: " + fmt.Sprintf(f, a...)) },
	}
	dev := device.NewDevice(tdev, conn.NewDefaultBind(), logger)
	f, err := ipc.UAPIOpen(name)
	if err != nil {
		dev.Close()
		return err
	}
	l, err := ipc.UAPIListen(name, f)
	if err != nil {
		dev.Close()
		return err
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go dev.IpcHandle(c)
		}
	}()
	if err := dev.Up(); err != nil {
		l.Close()
		dev.Close()
		return err
	}
	h.mu.Lock()
	h.us[name] = &userspaceDev{dev: dev, uapi: l}
	h.mu.Unlock()
	return nil
}

// DeleteLink implements Host.
func (h *LinuxHost) DeleteLink(name string) error {
	h.mu.Lock()
	u, ok := h.us[name]
	delete(h.us, name)
	h.mu.Unlock()
	if ok {
		u.uapi.Close()
		u.dev.Close()
		return nil
	}
	link, err := netlink.LinkByName(name)
	if err != nil {
		var nf netlink.LinkNotFoundError
		if errors.As(err, &nf) {
			return nil
		}
		return err
	}
	return netlink.LinkDel(link)
}

// Addresses implements Host.
func (h *LinuxHost) Addresses(name string) ([]netip.Prefix, error) {
	link, err := netlink.LinkByName(name)
	if err != nil {
		return nil, err
	}
	addrs, err := netlink.AddrList(link, netlink.FAMILY_ALL)
	if err != nil {
		return nil, err
	}
	out := make([]netip.Prefix, 0, len(addrs))
	for _, a := range addrs {
		if p, ok := ipnetToPrefix(a.IPNet, false); ok {
			out = append(out, p)
		}
	}
	return out, nil
}

// AddAddress implements Host.
func (h *LinuxHost) AddAddress(name string, p netip.Prefix) error {
	link, err := netlink.LinkByName(name)
	if err != nil {
		return err
	}
	a := &netlink.Addr{IPNet: prefixToIPNet(p, false)}
	if p.Addr().Is6() {
		a.Flags = unix.IFA_F_NODAD
	}
	return netlink.AddrReplace(link, a)
}

// IPv6Disabled implements IPv6Prober: no IPv6 in the kernel (/proc/net/if_inet6 missing)
// or disable_ipv6=1 on the interface (inherited from net.ipv6.conf.default when created).
func (h *LinuxHost) IPv6Disabled(name string) bool {
	if _, err := os.Stat("/proc/net/if_inet6"); err != nil {
		return true
	}
	b, err := os.ReadFile("/proc/sys/net/ipv6/conf/" + name + "/disable_ipv6")
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	return strings.TrimSpace(string(b)) == "1"
}

// DelAddress implements Host.
func (h *LinuxHost) DelAddress(name string, p netip.Prefix) error {
	link, err := netlink.LinkByName(name)
	if err != nil {
		return err
	}
	return netlink.AddrDel(link, &netlink.Addr{IPNet: prefixToIPNet(p, false)})
}

// Routes implements Host.
func (h *LinuxHost) Routes(name string) ([]netip.Prefix, error) {
	link, err := netlink.LinkByName(name)
	if err != nil {
		return nil, err
	}
	rs, err := netlink.RouteListFiltered(netlink.FAMILY_ALL, &netlink.Route{LinkIndex: link.Attrs().Index, Protocol: RouteProtocol},
		netlink.RT_FILTER_OIF|netlink.RT_FILTER_PROTOCOL)
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, r := range rs {
		if r.Dst == nil {
			continue
		}
		if p, ok := ipnetToPrefix(r.Dst, true); ok {
			out = append(out, p)
		}
	}
	return out, nil
}

func (h *LinuxHost) route(name string, p netip.Prefix) (*netlink.Route, error) {
	link, err := netlink.LinkByName(name)
	if err != nil {
		return nil, err
	}
	return &netlink.Route{LinkIndex: link.Attrs().Index, Dst: prefixToIPNet(p, true), Protocol: RouteProtocol, Scope: netlink.SCOPE_LINK}, nil
}

// AddRoute implements Host.
func (h *LinuxHost) AddRoute(name string, p netip.Prefix) error {
	r, err := h.route(name, p)
	if err != nil {
		return err
	}
	return netlink.RouteReplace(r)
}

// DelRoute implements Host.
func (h *LinuxHost) DelRoute(name string, p netip.Prefix) error {
	r, err := h.route(name, p)
	if err != nil {
		return err
	}
	err = netlink.RouteDel(r)
	if errors.Is(err, unix.ESRCH) {
		return nil
	}
	return err
}

// LocalSubnets implements Host.
func (h *LinuxHost) LocalSubnets(exclude string) ([]netip.Prefix, error) {
	links, err := netlink.LinkList()
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, l := range links {
		a := l.Attrs()
		if a.Name == exclude || a.Flags&net.FlagLoopback != 0 || a.Flags&net.FlagUp == 0 {
			continue
		}
		if _, isWG := l.(*netlink.Wireguard); isWG {
			continue
		}
		addrs, err := netlink.AddrList(l, netlink.FAMILY_ALL)
		if err != nil {
			continue
		}
		for _, ad := range addrs {
			p, ok := ipnetToPrefix(ad.IPNet, true)
			if !ok || p.Addr().IsLinkLocalUnicast() || p.Bits() == p.Addr().BitLen() {
				continue
			}
			out = append(out, p)
		}
	}
	return out, nil
}

// Tunnels implements Host: every other WireGuard link with its addresses (as networks) and its routes in
// the main table, whoever installed them (wrn instances use protocol 157, wg-quick uses boot/static).
func (h *LinuxHost) Tunnels(exclude string) ([]Tunnel, error) {
	links, err := netlink.LinkList()
	if err != nil {
		return nil, err
	}
	var out []Tunnel
	for _, l := range links {
		if _, isWG := l.(*netlink.Wireguard); !isWG && l.Type() != "wireguard" && l.Type() != "tun" {
			continue
		}
		a := l.Attrs()
		if a.Name == exclude {
			continue
		}
		t := Tunnel{Name: a.Name}
		if addrs, err := netlink.AddrList(l, netlink.FAMILY_ALL); err == nil {
			for _, ad := range addrs {
				if p, ok := ipnetToPrefix(ad.IPNet, true); ok && !p.Addr().IsLinkLocalUnicast() {
					t.Prefixes = append(t.Prefixes, p)
				}
			}
		}
		rs, err := netlink.RouteListFiltered(netlink.FAMILY_ALL, &netlink.Route{LinkIndex: a.Index, Table: unix.RT_TABLE_MAIN},
			netlink.RT_FILTER_OIF|netlink.RT_FILTER_TABLE)
		if err == nil {
			for _, r := range rs {
				if r.Dst == nil {
					continue
				}
				if p, ok := ipnetToPrefix(r.Dst, true); ok && !p.Addr().IsLinkLocalUnicast() && !p.Addr().IsMulticast() {
					t.Prefixes = append(t.Prefixes, p)
				}
			}
		}
		// A TUN device without addresses or routes (not a tunnel in use) cannot conflict.
		if len(t.Prefixes) > 0 {
			out = append(out, t)
		}
	}
	return out, nil
}

// Device implements Host.
func (h *LinuxHost) Device(name string) (*wgtypes.Device, error) {
	c, err := h.wgc()
	if err != nil {
		return nil, err
	}
	d, err := c.Device(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return d, err
}

// ConfigureDevice implements Host.
func (h *LinuxHost) ConfigureDevice(name string, cfg wgtypes.Config) error {
	c, err := h.wgc()
	if err != nil {
		return err
	}
	return c.ConfigureDevice(name, cfg)
}

func ipnetToPrefix(n *net.IPNet, masked bool) (netip.Prefix, bool) {
	if n == nil {
		return netip.Prefix{}, false
	}
	a, ok := netip.AddrFromSlice(n.IP)
	if !ok {
		return netip.Prefix{}, false
	}
	a = a.Unmap()
	ones, _ := n.Mask.Size()
	p := netip.PrefixFrom(a, ones)
	if masked {
		p = p.Masked()
	}
	return p, true
}

func prefixToIPNet(p netip.Prefix, masked bool) *net.IPNet {
	if masked {
		p = p.Masked()
	}
	return &net.IPNet{IP: net.IP(p.Addr().AsSlice()), Mask: net.CIDRMask(p.Bits(), p.Addr().BitLen())}
}
