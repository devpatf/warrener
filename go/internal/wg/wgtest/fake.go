// Package wgtest provides an in-memory wg.Host for tests.
package wgtest

import (
	"fmt"
	"net/netip"
	"sync"
	"syscall"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/devpatf/warrener/go/internal/wg"
)

// Host is a fake wg.Host that records state and calls.
type Host struct {
	mu        sync.Mutex
	Links     map[string]*Link
	Local     []netip.Prefix
	Calls     []string
	Userspace bool
	// IPv6Off makes IPv6Disabled report true (disable_ipv6=1 detected up front).
	IPv6Off bool
	// RefuseIPv6 makes IPv6 address/route adds fail with EACCES like a kernel with
	// disable_ipv6=1 does (without the probe noticing).
	RefuseIPv6 bool
	// AddrErr, when set, fails every address add (a transient host problem).
	AddrErr error
	// Foreign are WireGuard tunnels the daemon does not manage (wg-quick, other hosts' tools).
	Foreign []wg.Tunnel
	// FullTunnel is the last full-tunnel state per interface (wg.FullTunnel); HalfRoutes makes
	// FullTunnelRoutes return the macOS-style halves instead of none (Linux style).
	FullTunnel map[string]wg.FullTunnelConfig
	HalfRoutes bool
	// GatewayExits are the gateway's GRE links (wg.Exits), ExitNodes the exit node's GRE link per device name;
	// Egress maps interface names to EgressUp answers ("" = default route).
	GatewayExits []wg.GRELink
	ExitNodes    map[string]wg.GRELink
	Egress       map[string]bool
}

// SetGatewayExits implements wg.Exits.
func (h *Host) SetGatewayExits(links []wg.GRELink) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if fmt.Sprint(links) != fmt.Sprint(h.GatewayExits) {
		var names []string
		for _, l := range links {
			names = append(names, l.Name)
		}
		h.rec("gateway exits %v", names)
	}
	h.GatewayExits = append([]wg.GRELink(nil), links...)
	return nil
}

// SetExitNode implements wg.Exits.
func (h *Host) SetExitNode(name string, link *wg.GRELink) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ExitNodes == nil {
		h.ExitNodes = map[string]wg.GRELink{}
	}
	prev, had := h.ExitNodes[name]
	if link == nil {
		if had {
			h.rec("exit node %s off", name)
		}
		delete(h.ExitNodes, name)
		return nil
	}
	if !had || prev != *link {
		h.rec("exit node %s on remote=%s", name, link.Remote)
	}
	h.ExitNodes[name] = *link
	return nil
}

// EgressUp implements wg.Exits.
func (h *Host) EgressUp(iface string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.Egress[iface]
}

// FullTunnelRoutes implements wg.FullTunnel.
func (h *Host) FullTunnelRoutes(ipv6 bool) []netip.Prefix {
	if h.HalfRoutes {
		return wg.HalfRoutes(ipv6)
	}
	return nil
}

// SetFullTunnel implements wg.FullTunnel.
func (h *Host) SetFullTunnel(name string, cfg wg.FullTunnelConfig) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.FullTunnel == nil {
		h.FullTunnel = map[string]wg.FullTunnelConfig{}
	}
	prev, had := h.FullTunnel[name]
	if !cfg.On {
		if had && prev.On {
			h.rec("fulltunnel %s off", name)
		}
		delete(h.FullTunnel, name)
		return nil
	}
	if _, ok := h.Links[name]; !ok {
		return fmt.Errorf("link %s not found", name)
	}
	if !had || prev != cfg {
		h.rec("fulltunnel %s on endpoint=%s v6=%v", name, cfg.Endpoint, cfg.IPv6)
	}
	h.FullTunnel[name] = cfg
	return nil
}

// IPv6Disabled implements wg.IPv6Prober.
func (h *Host) IPv6Disabled(string) bool { return h.IPv6Off }

// Link is the fake state of one interface.
type Link struct {
	MTU    int
	Addrs  []netip.Prefix
	Routes []netip.Prefix
	Dev    wgtypes.Device
}

// New returns an empty fake host.
func New() *Host { return &Host{Links: map[string]*Link{}} }

func (h *Host) rec(f string, a ...any) { h.Calls = append(h.Calls, fmt.Sprintf(f, a...)) }

// Reset clears the call log.
func (h *Host) Reset() {
	h.mu.Lock()
	h.Calls = nil
	h.mu.Unlock()
}

func (h *Host) link(name string) (*Link, error) {
	l, ok := h.Links[name]
	if !ok {
		return nil, fmt.Errorf("link %s not found", name)
	}
	return l, nil
}

func (h *Host) EnsureLink(name string, mtu int) (bool, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, ok := h.Links[name]
	if !ok {
		h.rec("link add %s mtu %d", name, mtu)
		l = &Link{MTU: mtu, Dev: wgtypes.Device{Name: name}}
		h.Links[name] = l
	} else if l.MTU != mtu {
		h.rec("link set %s mtu %d", name, mtu)
		l.MTU = mtu
	}
	return h.Userspace, nil
}

func (h *Host) DeleteLink(name string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.Links[name]; ok {
		h.rec("link del %s", name)
		delete(h.Links, name)
	}
	return nil
}

func (h *Host) Addresses(name string) ([]netip.Prefix, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return nil, err
	}
	return append([]netip.Prefix(nil), l.Addrs...), nil
}

func (h *Host) AddAddress(name string, p netip.Prefix) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return err
	}
	if (h.RefuseIPv6 || h.IPv6Off) && p.Addr().Is6() {
		return syscall.EACCES
	}
	if h.AddrErr != nil {
		return h.AddrErr
	}
	h.rec("addr add %s dev %s", p, name)
	l.Addrs = append(l.Addrs, p)
	return nil
}

func (h *Host) DelAddress(name string, p netip.Prefix) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return err
	}
	h.rec("addr del %s dev %s", p, name)
	l.Addrs = remove(l.Addrs, p)
	return nil
}

func (h *Host) Routes(name string) ([]netip.Prefix, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return nil, err
	}
	return append([]netip.Prefix(nil), l.Routes...), nil
}

func (h *Host) AddRoute(name string, p netip.Prefix) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return err
	}
	if (h.RefuseIPv6 || h.IPv6Off) && p.Addr().Is6() {
		return syscall.EACCES
	}
	h.rec("route add %s dev %s", p, name)
	l.Routes = append(l.Routes, p)
	return nil
}

func (h *Host) DelRoute(name string, p netip.Prefix) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return err
	}
	h.rec("route del %s dev %s", p, name)
	l.Routes = remove(l.Routes, p)
	return nil
}

func (h *Host) LocalSubnets(string) ([]netip.Prefix, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]netip.Prefix(nil), h.Local...), nil
}

// Tunnels implements wg.Host: every other fake link (all fake links are WireGuard) plus Foreign.
func (h *Host) Tunnels(exclude string) ([]wg.Tunnel, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []wg.Tunnel
	for name, l := range h.Links {
		if name == exclude {
			continue
		}
		t := wg.Tunnel{Name: name}
		for _, a := range l.Addrs {
			t.Prefixes = append(t.Prefixes, a.Masked())
		}
		t.Prefixes = append(t.Prefixes, l.Routes...)
		if len(t.Prefixes) > 0 {
			out = append(out, t)
		}
	}
	for _, f := range h.Foreign {
		if f.Name != exclude {
			out = append(out, f)
		}
	}
	return out, nil
}

func (h *Host) Device(name string) (*wgtypes.Device, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, ok := h.Links[name]
	if !ok {
		return nil, nil
	}
	d := l.Dev
	d.Peers = append([]wgtypes.Peer(nil), l.Dev.Peers...)
	return &d, nil
}

// ConfigureDevice applies cfg with wgctrl semantics.
func (h *Host) ConfigureDevice(name string, cfg wgtypes.Config) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, err := h.link(name)
	if err != nil {
		return err
	}
	d := &l.Dev
	if cfg.PrivateKey != nil {
		h.rec("wg set %s private-key", name)
		d.PrivateKey = *cfg.PrivateKey
		d.PublicKey = cfg.PrivateKey.PublicKey()
	}
	if cfg.ListenPort != nil {
		h.rec("wg set %s listen-port %d", name, *cfg.ListenPort)
		d.ListenPort = *cfg.ListenPort
	}
	if cfg.ReplacePeers {
		d.Peers = nil
	}
	for _, pc := range cfg.Peers {
		idx := -1
		for i, p := range d.Peers {
			if p.PublicKey == pc.PublicKey {
				idx = i
			}
		}
		switch {
		case pc.Remove:
			h.rec("wg peer remove %s", short(pc.PublicKey))
			if idx >= 0 {
				d.Peers = append(d.Peers[:idx], d.Peers[idx+1:]...)
			}
			continue
		case idx < 0 && pc.UpdateOnly:
			continue
		case idx < 0:
			h.rec("wg peer add %s", short(pc.PublicKey))
			d.Peers = append(d.Peers, wgtypes.Peer{PublicKey: pc.PublicKey})
			idx = len(d.Peers) - 1
		default:
			h.rec("wg peer update %s", short(pc.PublicKey))
		}
		p := &d.Peers[idx]
		if pc.Endpoint != nil {
			p.Endpoint = pc.Endpoint
		}
		if pc.PersistentKeepaliveInterval != nil {
			p.PersistentKeepaliveInterval = *pc.PersistentKeepaliveInterval
		}
		if pc.ReplaceAllowedIPs {
			p.AllowedIPs = nil
		}
		p.AllowedIPs = append(p.AllowedIPs, pc.AllowedIPs...)
	}
	return nil
}

// Peer returns the fake peer for key.
func (h *Host) Peer(name string, key wgtypes.Key) *wgtypes.Peer {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, ok := h.Links[name]
	if !ok {
		return nil
	}
	for i := range l.Dev.Peers {
		if l.Dev.Peers[i].PublicKey == key {
			p := l.Dev.Peers[i]
			return &p
		}
	}
	return nil
}

func short(k wgtypes.Key) string { return k.String()[:8] }

func remove(ps []netip.Prefix, p netip.Prefix) []netip.Prefix {
	out := ps[:0]
	for _, x := range ps {
		if x != p {
			out = append(out, x)
		}
	}
	return out
}
