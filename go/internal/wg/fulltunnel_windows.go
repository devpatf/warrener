//go:build windows

package wg

import (
	"errors"
	"fmt"
	"net/netip"
	"sync"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// FullTunnelRoutes implements FullTunnel: default routes on the adapter, which wins through its metric 0.
func (h *WindowsHost) FullTunnelRoutes(ipv6 bool) []netip.Prefix { return DefaultRoutes(ipv6) }

// winFullTunnel keeps wireguard-go's socket on the physical uplink while the adapter carries the default route:
// the socket is bound (IP_UNICAST_IF) to the interface of the best other default route, re-evaluated on every
// route or interface change.
type winFullTunnel struct {
	mu     sync.Mutex
	binder conn.BindSocketToInterface
	luid   winipcfg.LUID
	v6     bool
	last   map[winipcfg.AddressFamily]uint32 // bound interface index per family
	cbs     []interface{ Unregister() error }
	log     func(msg string, args ...any)
	stopped bool
}

// SetFullTunnel implements FullTunnel.
func (h *WindowsHost) SetFullTunnel(name string, cfg FullTunnelConfig) error {
	h.mu.Lock()
	d, ok := h.devs[name]
	h.mu.Unlock()
	if !ok {
		if cfg.On {
			return fmt.Errorf("interface %s: %w", name, errNoLink)
		}
		return nil
	}
	if !cfg.On {
		if d.ft == nil {
			return nil
		}
		d.ft.stop()
		d.ft = nil
		return setAutomaticMetric(d.luid)
	}
	binder, ok := d.dev.Bind().(conn.BindSocketToInterface)
	if !ok {
		return errors.New("wireguard-go bind cannot be bound to an interface")
	}
	if err := setMetricZero(d.luid, cfg.IPv6); err != nil {
		return err
	}
	if d.ft == nil {
		ft := &winFullTunnel{binder: binder, luid: d.luid, last: map[winipcfg.AddressFamily]uint32{},
			log: func(msg string, args ...any) { h.Log.Warn(msg, args...) }}
		if err := ft.start(); err != nil {
			return err
		}
		d.ft = ft
	}
	d.ft.mu.Lock()
	d.ft.binder, d.ft.v6 = binder, cfg.IPv6
	d.ft.last = map[winipcfg.AddressFamily]uint32{} // the bind may have been reopened: bind again
	d.ft.mu.Unlock()
	return d.ft.rebind()
}

func setMetricZero(luid winipcfg.LUID, v6 bool) error {
	for _, fam := range []winipcfg.AddressFamily{windows.AF_INET, windows.AF_INET6} {
		ipif, err := luid.IPInterface(fam)
		if err != nil {
			if fam == windows.AF_INET6 {
				continue
			}
			return fmt.Errorf("read interface settings: %w", err)
		}
		if fam == windows.AF_INET6 && !v6 {
			continue
		}
		if !ipif.UseAutomaticMetric && ipif.Metric == 0 {
			continue
		}
		ipif.UseAutomaticMetric = false
		ipif.Metric = 0
		if err := ipif.Set(); err != nil {
			return fmt.Errorf("set interface metric: %w", err)
		}
	}
	return nil
}

func setAutomaticMetric(luid winipcfg.LUID) error {
	var errs []error
	for _, fam := range []winipcfg.AddressFamily{windows.AF_INET, windows.AF_INET6} {
		ipif, err := luid.IPInterface(fam)
		if err != nil || ipif.UseAutomaticMetric {
			continue
		}
		ipif.UseAutomaticMetric = true
		if err := ipif.Set(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (ft *winFullTunnel) start() error {
	rc, err := winipcfg.RegisterRouteChangeCallback(func(_ winipcfg.MibNotificationType, r *winipcfg.MibIPforwardRow2) {
		if r != nil && r.DestinationPrefix.PrefixLength == 0 {
			go ft.rebindLogged()
		}
	})
	if err != nil {
		return fmt.Errorf("watch routes: %w", err)
	}
	ic, err := winipcfg.RegisterInterfaceChangeCallback(func(t winipcfg.MibNotificationType, _ *winipcfg.MibIPInterfaceRow) {
		if t == winipcfg.MibParameterNotification || t == winipcfg.MibAddInstance || t == winipcfg.MibDeleteInstance {
			go ft.rebindLogged()
		}
	})
	if err != nil {
		_ = rc.Unregister()
		return fmt.Errorf("watch interfaces: %w", err)
	}
	ft.cbs = []interface{ Unregister() error }{rc, ic}
	return nil
}

func (ft *winFullTunnel) stop() {
	for _, c := range ft.cbs {
		_ = c.Unregister()
	}
	ft.mu.Lock()
	defer ft.mu.Unlock()
	ft.stopped = true
	// Unbind: back to the routing table (the adapter's default routes go away with full tunnel off).
	_ = ft.binder.BindSocketToInterface4(0, false)
	_ = ft.binder.BindSocketToInterface6(0, false)
}

func (ft *winFullTunnel) rebindLogged() {
	if err := ft.rebind(); err != nil && ft.log != nil {
		ft.log("bind WireGuard socket to the uplink", "err", err)
	}
}

// rebind binds the socket of each family to the interface of the best default route that is not ours. Without
// one the family is blackholed, so handshakes never loop into the tunnel itself.
func (ft *winFullTunnel) rebind() error {
	ft.mu.Lock()
	defer ft.mu.Unlock()
	if ft.stopped {
		return nil
	}
	fams := []winipcfg.AddressFamily{windows.AF_INET}
	if ft.v6 {
		fams = append(fams, windows.AF_INET6)
	}
	var errs []error
	for _, fam := range fams {
		idx, err := bestDefaultIndex(fam, ft.luid)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if last, ok := ft.last[fam]; ok && last == idx {
			continue
		}
		blackhole := idx == 0
		if fam == windows.AF_INET {
			err = ft.binder.BindSocketToInterface4(idx, blackhole)
		} else {
			err = ft.binder.BindSocketToInterface6(idx, blackhole)
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		ft.last[fam] = idx
	}
	return errors.Join(errs...)
}

func bestDefaultIndex(fam winipcfg.AddressFamily, ours winipcfg.LUID) (uint32, error) {
	rows, err := winipcfg.GetIPForwardTable2(fam)
	if err != nil {
		return 0, err
	}
	lowest := ^uint64(0)
	index := uint32(0)
	for i := range rows {
		r := &rows[i]
		if r.DestinationPrefix.PrefixLength != 0 || r.InterfaceLUID == ours {
			continue
		}
		ifrow, err := r.InterfaceLUID.Interface()
		if err != nil || ifrow.OperStatus != winipcfg.IfOperStatusUp {
			continue
		}
		ipif, err := r.InterfaceLUID.IPInterface(fam)
		if err != nil {
			continue
		}
		if m := uint64(r.Metric) + uint64(ipif.Metric); m < lowest {
			lowest, index = m, r.InterfaceIndex
		}
	}
	return index, nil
}
