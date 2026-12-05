//go:build darwin

package wg

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os/exec"
	"slices"
	"strings"
	"sync"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// DarwinHost implements Host on macOS: wireguard-go on a utun device inside the daemon (configured in-process
// through UAPI, uapi.go); addresses and routes with ifconfig(8) and route(8). The kernel names utun devices
// itself (utunN), so the logical interface name (wrn0, wrn-<instance>) maps to the utun it got. The device goes
// away with the daemon process.
type DarwinHost struct {
	Log *slog.Logger
	// Run executes a command (ifconfig, route); replaced in tests.
	Run func(args ...string) error
	// Output runs a command from /usr/sbin (netstat) and returns its output; replaced in tests.
	Output func(args ...string) (string, error)

	mu   sync.Mutex
	devs map[string]*darwinDev
}

type darwinDev struct {
	dev    *device.Device
	ifname string
	mtu    int
	routes []netip.Prefix
	ft     *darwinFT // set while all traffic goes through the utun
}

// NewDarwinHost returns the real OS layer.
func NewDarwinHost(log *slog.Logger) *DarwinHost {
	if log == nil {
		log = slog.Default()
	}
	return &DarwinHost{Log: log, Run: runCmd, Output: runOutput, devs: map[string]*darwinDev{}}
}

func runCmd(args ...string) error {
	cmd := exec.Command("/sbin/"+args[0], args[1:]...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(out.String()))
	}
	return nil
}

// Close removes every utun this process created.
func (h *DarwinHost) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for name, d := range h.devs {
		if ft := d.ft; ft != nil {
			close(ft.stop)
			if ft.added {
				_ = h.Run(macHostRouteArgs("delete", ft.endpoint, ft.via)...)
			}
		}
		d.dev.Close()
		delete(h.devs, name)
	}
}

func (h *DarwinHost) get(name string) (*darwinDev, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.devs[name]
	if !ok {
		return nil, fmt.Errorf("interface %s: not found", name)
	}
	return d, nil
}

// Ifname is the utun device behind the logical interface name ("" when down).
func (h *DarwinHost) Ifname(name string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d, ok := h.devs[name]; ok {
		return d.ifname
	}
	return ""
}

// EnsureLink implements Host (always userspace).
func (h *DarwinHost) EnsureLink(name string, mtu int) (bool, error) {
	if mtu <= 0 {
		mtu = 1420
	}
	h.mu.Lock()
	d, ok := h.devs[name]
	h.mu.Unlock()
	if ok {
		if d.mtu != mtu {
			if err := h.Run(macMTUArgs(d.ifname, mtu)...); err != nil {
				return true, err
			}
			d.mtu = mtu
		}
		return true, nil
	}
	tdev, err := tun.CreateTUN("utun", mtu)
	if err != nil {
		return true, fmt.Errorf("create utun: %w", err)
	}
	ifname, err := tdev.Name()
	if err != nil {
		tdev.Close()
		return true, err
	}
	logger := &device.Logger{
		Verbosef: func(string, ...any) {},
		Errorf:   func(f string, a ...any) { h.Log.Error("wireguard-go: " + fmt.Sprintf(f, a...)) },
	}
	dev := device.NewDevice(tdev, conn.NewDefaultBind(), logger)
	if err := dev.Up(); err != nil {
		dev.Close()
		return true, err
	}
	if err := h.Run(macMTUArgs(ifname, mtu)...); err != nil {
		dev.Close()
		return true, err
	}
	h.mu.Lock()
	h.devs[name] = &darwinDev{dev: dev, ifname: ifname, mtu: mtu}
	h.mu.Unlock()
	h.Log.Info("utun created", "iface", name, "device", ifname)
	return true, nil
}

// DeleteLink implements Host.
func (h *DarwinHost) DeleteLink(name string) error {
	h.mu.Lock()
	d, ok := h.devs[name]
	delete(h.devs, name)
	var ft *darwinFT
	if ok {
		ft, d.ft = d.ft, nil
	}
	h.mu.Unlock()
	if ft != nil {
		close(ft.stop)
		h.delHostRoute(ft) // the endpoint route is on the uplink, not on the utun
	}
	if ok {
		d.dev.Close() // the utun and its addresses and routes disappear with it
	}
	return nil
}

func ifacePrefixes(ifname string) ([]netip.Prefix, error) {
	ifi, err := net.InterfaceByName(ifname)
	if err != nil {
		return nil, err
	}
	addrs, err := ifi.Addrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, a := range addrs {
		n, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		ip, ok := netip.AddrFromSlice(n.IP)
		if !ok {
			continue
		}
		ip = ip.Unmap()
		if ip.IsLinkLocalUnicast() {
			continue
		}
		ones, _ := n.Mask.Size()
		out = append(out, netip.PrefixFrom(ip, ones))
	}
	return out, nil
}

// Addresses implements Host.
func (h *DarwinHost) Addresses(name string) ([]netip.Prefix, error) {
	d, err := h.get(name)
	if err != nil {
		return nil, err
	}
	return ifacePrefixes(d.ifname)
}

// AddAddress implements Host.
func (h *DarwinHost) AddAddress(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	return h.Run(macAddAddrArgs(d.ifname, p)...)
}

// DelAddress implements Host.
func (h *DarwinHost) DelAddress(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	return h.Run(macDelAddrArgs(d.ifname, p)...)
}

// Routes implements Host: the routes this process added through the utun.
func (h *DarwinHost) Routes(name string) ([]netip.Prefix, error) {
	d, err := h.get(name)
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(d.routes), nil
}

// AddRoute implements Host.
func (h *DarwinHost) AddRoute(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	p = p.Masked()
	if err := h.Run(macRouteArgs("add", d.ifname, p)...); err != nil && !strings.Contains(err.Error(), "File exists") {
		return err
	}
	h.mu.Lock()
	if !slices.Contains(d.routes, p) {
		d.routes = append(d.routes, p)
	}
	h.mu.Unlock()
	return nil
}

// DelRoute implements Host.
func (h *DarwinHost) DelRoute(name string, p netip.Prefix) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	p = p.Masked()
	if err := h.Run(macRouteArgs("delete", d.ifname, p)...); err != nil && !strings.Contains(err.Error(), "not in table") {
		return err
	}
	h.mu.Lock()
	d.routes = slices.DeleteFunc(d.routes, func(x netip.Prefix) bool { return x == p })
	h.mu.Unlock()
	return nil
}

func isTunnelName(n string) bool {
	return strings.HasPrefix(n, "utun") || strings.HasPrefix(n, "ipsec") || strings.HasPrefix(n, "ppp") || strings.HasPrefix(n, "tun")
}

// LocalSubnets implements Host: directly connected subnets of the other interfaces (no tunnels).
func (h *DarwinHost) LocalSubnets(exclude string) ([]netip.Prefix, error) {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	own := h.Ifname(exclude)
	var out []netip.Prefix
	for _, ifi := range ifs {
		if ifi.Flags&net.FlagUp == 0 || ifi.Flags&net.FlagLoopback != 0 || ifi.Name == own || isTunnelName(ifi.Name) {
			continue
		}
		ps, err := ifacePrefixes(ifi.Name)
		if err != nil {
			continue
		}
		for _, p := range ps {
			if p.Bits() != p.Addr().BitLen() {
				out = append(out, p.Masked())
			}
		}
	}
	return out, nil
}

// Tunnels implements Host: other utun/ipsec interfaces with their addresses (as networks).
func (h *DarwinHost) Tunnels(exclude string) ([]Tunnel, error) {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	own := h.Ifname(exclude)
	var out []Tunnel
	for _, ifi := range ifs {
		if ifi.Name == own || !isTunnelName(ifi.Name) || ifi.Flags&net.FlagUp == 0 {
			continue
		}
		ps, err := ifacePrefixes(ifi.Name)
		if err != nil || len(ps) == 0 {
			continue
		}
		t := Tunnel{Name: ifi.Name}
		for _, p := range ps {
			t.Prefixes = append(t.Prefixes, p.Masked())
		}
		out = append(out, t)
	}
	return out, nil
}

// Device implements Host.
func (h *DarwinHost) Device(name string) (*wgtypes.Device, error) {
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
func (h *DarwinHost) ConfigureDevice(name string, cfg wgtypes.Config) error {
	d, err := h.get(name)
	if err != nil {
		return err
	}
	if err := d.dev.IpcSet(uapiSetString(cfg)); err != nil {
		return errors.New("configure wireguard-go: " + err.Error())
	}
	return nil
}
