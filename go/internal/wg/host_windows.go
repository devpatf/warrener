//go:build windows

package wg

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// WindowsHost implements Host with wireguard-go on a Wintun adapter (wintun.dll next to wrn.exe) and
// the IP Helper API. The device lives inside the daemon process and is configured in-process through
// UAPI (uapi.go): when the service stops, the adapter goes away with it (Wintun also removes adapters
// of crashed processes on the next start).
type WindowsHost struct {
	Log *slog.Logger

	mu   sync.Mutex
	devs map[string]*winDev
}

type winDev struct {
	dev  *device.Device
	luid winipcfg.LUID
	mtu  int
	ft   *winFullTunnel // set while all traffic goes through the adapter
}

func init() {
	// The adapter's description ("Warrener Tunnel") and the Wintun pool it is created in.
	tun.WintunTunnelType = "Warrener"
}

// NewWindowsHost returns the real OS layer.
func NewWindowsHost(log *slog.Logger) *WindowsHost {
	if log == nil {
		log = slog.Default()
	}
	return &WindowsHost{Log: log, devs: map[string]*winDev{}}
}

// Close removes every adapter this process created.
func (h *WindowsHost) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for name, d := range h.devs {
		d.close()
		delete(h.devs, name)
	}
}

func (d *winDev) close() {
	if d.ft != nil {
		for _, c := range d.ft.cbs {
			_ = c.Unregister()
		}
		d.ft = nil
	}
	d.dev.Close() // closes the TUN device, which deletes the Wintun adapter
}

func (h *WindowsHost) get(name string) (*winDev, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.devs[name]
	if !ok {
		return nil, fmt.Errorf("interface %s: %w", name, errNoLink)
	}
	return d, nil
}

var errNoLink = errors.New("not found")

// adapterGUID is stable per interface name, so Windows recognises the adapter (and keeps its network
// profile) across restarts instead of announcing a new network every time.
func adapterGUID(name string) *windows.GUID {
	sum := sha256.Sum256([]byte("Warrener Wintun adapter v1\x00" + name))
	g := &windows.GUID{
		Data1: binary.LittleEndian.Uint32(sum[0:4]),
		Data2: binary.LittleEndian.Uint16(sum[4:6]),
		Data3: binary.LittleEndian.Uint16(sum[6:8]),
	}
	copy(g.Data4[:], sum[8:16])
	g.Data3 = g.Data3&0x0fff | 0x5000 // RFC 4122 version 5 (name-based) …
	g.Data4[0] = g.Data4[0]&0x3f | 0x80
	return g
}

// EnsureLink implements Host. The device is always userspace (wireguard-go).
func (h *WindowsHost) EnsureLink(name string, mtu int) (bool, error) {
	if mtu <= 0 {
		mtu = 1420
	}
	h.mu.Lock()
	d, ok := h.devs[name]
	h.mu.Unlock()
	if ok {
		if d.mtu != mtu {
			if err := setInterfaceParams(d.luid, mtu); err != nil {
				return true, err
			}
			d.mtu = mtu
		}
		return true, nil
	}

	tdev, err := tun.CreateTUNWithRequestedGUID(name, adapterGUID(name), mtu)
	if err != nil {
		return true, fmt.Errorf("create Wintun adapter %s (is wintun.dll next to wrn.exe?): %w", name, err)
	}
	nt, ok := tdev.(*tun.NativeTun)
	if !ok {
		tdev.Close()
		return true, errors.New("unexpected TUN device type")
	}
	luid := winipcfg.LUID(nt.LUID())
	logger := &device.Logger{
		Verbosef: func(string, ...any) {},
		Errorf:   func(f string, a ...any) { h.Log.Error("wireguard-go: " + fmt.Sprintf(f, a...)) },
	}
	dev := device.NewDevice(tdev, conn.NewDefaultBind(), logger)
	if err := dev.Up(); err != nil {
		dev.Close()
		return true, err
	}
	d = &winDev{dev: dev, luid: luid, mtu: mtu}
	if err := setInterfaceParams(luid, mtu); err != nil {
		d.close()
		return true, err
	}
	h.mu.Lock()
	h.devs[name] = d
	h.mu.Unlock()
	h.Log.Info("Wintun adapter created", "iface", name)
	return true, nil
}

// setInterfaceParams sets the MTU and turns off what a point-to-point tunnel does not need
// (duplicate address detection, router discovery), like WireGuard for Windows does.
func setInterfaceParams(luid winipcfg.LUID, mtu int) error {
	for _, fam := range []winipcfg.AddressFamily{windows.AF_INET, windows.AF_INET6} {
		ipif, err := luid.IPInterface(fam)
		if err != nil {
			if fam == windows.AF_INET6 {
				continue // IPv6 disabled on this host
			}
			return fmt.Errorf("read interface settings: %w", err)
		}
		ipif.RouterDiscoveryBehavior = winipcfg.RouterDiscoveryDisabled
		ipif.DadTransmits = 0
		ipif.ManagedAddressConfigurationSupported = false
		ipif.OtherStatefulConfigurationSupported = false
		ipif.NLMTU = uint32(mtu)
		if err := ipif.Set(); err != nil && fam == windows.AF_INET {
			return fmt.Errorf("set interface MTU: %w", err)
		}
	}
	return nil
}

// DeleteLink implements Host.
func (h *WindowsHost) DeleteLink(name string) error {
	h.mu.Lock()
	d, ok := h.devs[name]
	delete(h.devs, name)
	h.mu.Unlock()
	if ok {
		d.close()
	}
	return nil
}

// Addresses implements Host.
func (h *WindowsHost) Addresses(name string) ([]netip.Prefix, error) {
	d, err := h.get(name)
	if err != nil {
		return nil, err
	}
	return luidAddresses(d.luid)
}

func luidAddresses(luid winipcfg.LUID) ([]netip.Prefix, error) {
	rows, err := winipcfg.GetUnicastIPAddressTable(windows.AF_UNSPEC)
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for i := range rows {
		if rows[i].InterfaceLUID != luid {
			continue
		}
		a := rows[i].Address.Addr()
		if !a.IsValid() || a.IsLinkLocalUnicast() {
			continue
		}
		out = append(out, netip.PrefixFrom(a.Unmap(), int(rows[i].OnLinkPrefixLength)))
	}
	return out, nil
}

// AddAddress implements Host.
func (h *WindowsHost) AddAddress(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	err = d.luid.AddIPAddress(p)
	if errors.Is(err, windows.ERROR_OBJECT_ALREADY_EXISTS) {
		return nil
	}
	return err
}

// DelAddress implements Host.
func (h *WindowsHost) DelAddress(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	err = d.luid.DeleteIPAddress(p)
	if errors.Is(err, windows.ERROR_NOT_FOUND) {
		return nil
	}
	return err
}

// IPv6Disabled implements IPv6Prober: the adapter has no IPv6 interface (IPv6 unbound or disabled).
func (h *WindowsHost) IPv6Disabled(name string) bool {
	d, err := h.get(name)
	if err != nil {
		return false
	}
	_, err = d.luid.IPInterface(windows.AF_INET6)
	return err != nil
}

// Routes implements Host: the static routes (protocol "network management", what CreateIpForwardEntry2
// sets) on the adapter. The on-link routes Windows derives from the addresses are not Warrener's.
func (h *WindowsHost) Routes(name string) ([]netip.Prefix, error) {
	d, err := h.get(name)
	if err != nil {
		return nil, err
	}
	return luidRoutes(d.luid, true)
}

func luidRoutes(luid winipcfg.LUID, staticOnly bool) ([]netip.Prefix, error) {
	rows, err := winipcfg.GetIPForwardTable2(windows.AF_UNSPEC)
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for i := range rows {
		r := &rows[i]
		if r.InterfaceLUID != luid || (staticOnly && r.Protocol != winipcfg.RouteProtocolNetMgmt) {
			continue
		}
		p := r.DestinationPrefix.Prefix()
		if !p.IsValid() || p.Addr().IsMulticast() || p.Addr().IsLinkLocalUnicast() || isBroadcastRoute(p) {
			continue
		}
		out = append(out, netip.PrefixFrom(p.Addr().Unmap(), p.Bits()).Masked())
	}
	return out, nil
}

func isBroadcastRoute(p netip.Prefix) bool {
	return p == netip.PrefixFrom(netip.AddrFrom4([4]byte{255, 255, 255, 255}), 32)
}

func unspecified(p netip.Prefix) netip.Addr {
	if p.Addr().Is4() {
		return netip.IPv4Unspecified()
	}
	return netip.IPv6Unspecified()
}

// AddRoute implements Host (on-link through the adapter, metric 0 + interface metric).
func (h *WindowsHost) AddRoute(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	p = p.Masked()
	err = d.luid.AddRoute(p, unspecified(p), 0)
	if errors.Is(err, windows.ERROR_OBJECT_ALREADY_EXISTS) {
		return nil
	}
	return err
}

// DelRoute implements Host.
func (h *WindowsHost) DelRoute(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	p = p.Masked()
	err = d.luid.DeleteRoute(p, unspecified(p))
	if errors.Is(err, windows.ERROR_NOT_FOUND) {
		return nil
	}
	return err
}

// adapters lists the adapters that are up, with IPv4 and IPv6 addresses.
func adapters() ([]*winipcfg.IPAdapterAddresses, error) {
	all, err := winipcfg.GetAdaptersAddresses(windows.AF_UNSPEC, winipcfg.GAAFlagSkipAnycast|winipcfg.GAAFlagSkipMulticast|winipcfg.GAAFlagSkipDNSServer)
	if err != nil {
		return nil, err
	}
	var out []*winipcfg.IPAdapterAddresses
	for _, a := range all {
		if a.OperStatus == winipcfg.IfOperStatusUp && a.IfType != winipcfg.IfTypeSoftwareLoopback {
			out = append(out, a)
		}
	}
	return out, nil
}

func adapterPrefixes(a *winipcfg.IPAdapterAddresses, hostRoutes bool) []netip.Prefix {
	var out []netip.Prefix
	for u := a.FirstUnicastAddress; u != nil; u = u.Next {
		ip, ok := netip.AddrFromSlice(u.Address.IP())
		if !ok {
			continue
		}
		ip = ip.Unmap()
		p := netip.PrefixFrom(ip, int(u.OnLinkPrefixLength))
		if !p.IsValid() || ip.IsLinkLocalUnicast() || (!hostRoutes && p.Bits() == ip.BitLen()) {
			continue
		}
		out = append(out, p.Masked())
	}
	return out
}

// isTunnelAdapter: WireGuard (WireGuardNT, Wintun-based wireguard-go, Tailscale, other wrn instances)
// and other TUN-style VPN adapters.
func isTunnelAdapter(a *winipcfg.IPAdapterAddresses) bool {
	if a.IfType == winipcfg.IfTypePropVirtual || a.IfType == winipcfg.IfTypeTunnel {
		return true
	}
	d := strings.ToLower(a.Description())
	return strings.Contains(d, "wireguard") || strings.Contains(d, "wintun") || strings.Contains(d, "tunnel")
}

// LocalSubnets implements Host: directly connected subnets of the other adapters (no tunnels).
func (h *WindowsHost) LocalSubnets(exclude string) ([]netip.Prefix, error) {
	as, err := adapters()
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, a := range as {
		if a.FriendlyName() == exclude || isTunnelAdapter(a) {
			continue
		}
		out = append(out, adapterPrefixes(a, false)...)
	}
	return out, nil
}

// Tunnels implements Host: the other tunnel adapters with their addresses (as networks) and the static
// routes through them.
func (h *WindowsHost) Tunnels(exclude string) ([]Tunnel, error) {
	as, err := adapters()
	if err != nil {
		return nil, err
	}
	var out []Tunnel
	for _, a := range as {
		if a.FriendlyName() == exclude || !isTunnelAdapter(a) {
			continue
		}
		t := Tunnel{Name: a.FriendlyName(), Prefixes: adapterPrefixes(a, true)}
		if rs, err := luidRoutes(a.LUID, true); err == nil {
			for _, r := range rs {
				if !IsFullTunnelRoute(r) { // a tunnel routing all traffic does not own the whole address space
					t.Prefixes = append(t.Prefixes, r)
				}
			}
		}
		if len(t.Prefixes) > 0 {
			out = append(out, t)
		}
	}
	return out, nil
}

// Device implements Host.
func (h *WindowsHost) Device(name string) (*wgtypes.Device, error) {
	d, err := h.get(name)
	if err != nil {
		return nil, err
	}
	s, err := d.dev.IpcGet()
	if err != nil {
		return nil, err
	}
	return parseUAPIGet(name, s)
}

// ConfigureDevice implements Host.
func (h *WindowsHost) ConfigureDevice(name string, cfg wgtypes.Config) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	return d.dev.IpcSet(uapiSetString(cfg))
}
