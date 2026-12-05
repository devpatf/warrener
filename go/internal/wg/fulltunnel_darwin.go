//go:build darwin

package wg

import (
	"bytes"
	"fmt"
	"net/netip"
	"os/exec"
	"strings"
	"time"
)

// FullTunnelRoutes implements FullTunnel: two halves per family, more specific than any default route, so the
// system's default route stays untouched (like wg-quick on macOS).
func (h *DarwinHost) FullTunnelRoutes(ipv6 bool) []netip.Prefix { return HalfRoutes(ipv6) }

// darwinFT keeps the host route to the gateway endpoint on the current uplink.
type darwinFT struct {
	stop     chan struct{}
	endpoint netip.Addr
	via      macDefault
	added    bool
}

// uplinkCheck is how often the uplink is re-read (Wi-Fi changes, cable plugged in).
const uplinkCheck = 5 * time.Second

func runOutput(args ...string) (string, error) {
	cmd := exec.Command("/usr/sbin/"+args[0], args[1:]...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(out.String()))
	}
	return out.String(), nil
}

// SetFullTunnel implements FullTunnel.
func (h *DarwinHost) SetFullTunnel(name string, cfg FullTunnelConfig) error {
	h.mu.Lock()
	d, ok := h.devs[name]
	if !ok {
		h.mu.Unlock()
		if cfg.On {
			return fmt.Errorf("interface %s: not found", name)
		}
		return nil
	}
	if !cfg.On {
		ft := d.ft
		d.ft = nil
		h.mu.Unlock()
		if ft != nil {
			close(ft.stop)
			h.delHostRoute(ft)
		}
		return nil
	}
	if d.ft == nil {
		d.ft = &darwinFT{stop: make(chan struct{})}
		go h.watchUplink(name, d.ft)
	}
	ft := d.ft
	h.mu.Unlock()
	return h.syncHostRoute(name, ft, cfg.Endpoint)
}

func (h *DarwinHost) watchUplink(name string, ft *darwinFT) {
	t := time.NewTicker(uplinkCheck)
	defer t.Stop()
	for {
		select {
		case <-ft.stop:
			return
		case <-t.C:
			h.mu.Lock()
			ep := ft.endpoint
			h.mu.Unlock()
			if err := h.syncHostRoute(name, ft, ep); err != nil {
				h.Log.Debug("keep gateway endpoint on the uplink", "err", err)
			}
		}
	}
}

// syncHostRoute points the host route for ep at the current uplink (no-op while nothing changed).
func (h *DarwinHost) syncHostRoute(name string, ft *darwinFT, ep netip.Addr) error {
	if !ep.IsValid() {
		return nil
	}
	ifname := h.Ifname(name)
	fam := "inet"
	if ep.Is6() {
		fam = "inet6"
	}
	out, err := h.Output("netstat", "-rn", "-f", fam)
	if err != nil {
		return err
	}
	via, ok := parseMacDefault(out, ifname)
	h.mu.Lock()
	same := ft.added && ft.endpoint == ep && ft.via == via
	h.mu.Unlock()
	if same {
		return nil
	}
	h.delHostRoute(ft)
	h.mu.Lock()
	ft.endpoint = ep
	h.mu.Unlock()
	if !ok {
		return fmt.Errorf("no default route outside the tunnel for %s", ep)
	}
	if err := h.Run(macHostRouteArgs("add", ep, via)...); err != nil && !strings.Contains(err.Error(), "File exists") {
		return err
	}
	h.mu.Lock()
	ft.via, ft.added = via, true
	h.mu.Unlock()
	h.Log.Info("gateway endpoint kept on the uplink", "endpoint", ep, "via", via.Gateway, "netif", via.Netif)
	return nil
}

func (h *DarwinHost) delHostRoute(ft *darwinFT) {
	h.mu.Lock()
	added, ep, via := ft.added, ft.endpoint, ft.via
	ft.added = false
	h.mu.Unlock()
	if added {
		_ = h.Run(macHostRouteArgs("delete", ep, via)...)
	}
}
