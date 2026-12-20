package daemon

import (
	"fmt"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/devpatf/warrener/go/pkg/ipc"
)

// Handshake watchdog (peers and machines, not gateways).
//
// A NAT in front of the peer can keep the outgoing mapping of the tunnel's UDP port alive while it drops what
// the gateway sends back. The keepalives keep that broken mapping in use, WireGuard retries the handshake for
// 90 s and then goes quiet until there is traffic again, and the tunnel stays down until the source port
// changes — restarting the daemon does not help, the interface keeps its port.
//
// The watchdog notices a gateway handshake older than WireGuard's session lifetime, first nudges WireGuard into
// a new handshake, and when that does not help either, rebinds the listen port to a random one: a new source
// port gets a new NAT mapping. Rebinds back off up to handshakeRebindMax while the handshake stays stale.
const (
	// handshakeStale: no valid session is left after REJECT_AFTER_TIME (180 s); with persistent keepalive a
	// healthy tunnel handshakes every two minutes.
	handshakeStale = 180 * time.Second
	// handshakeGrace: a fresh interface (no handshake yet) gets this long before it counts as stale.
	handshakeGrace = 30 * time.Second
	// handshakeNudgeEvery: how often a stale tunnel is nudged into a new handshake attempt.
	handshakeNudgeEvery = 30 * time.Second
	// handshakeRebindAfter: how long nudging may fail before the listen port changes.
	handshakeRebindAfter = 90 * time.Second
	handshakeRebindMax   = 30 * time.Minute
)

// handshakeWatch is the watchdog's volatile state (rtState.hs).
type handshakeWatch struct {
	staleSince time.Time // first check that found the handshake stale; zero = healthy
	nextNudge  time.Time
	nextRebind time.Time
	backoff    Backoff
	nudges     int
	rebinds    int
	lastPort   int // listen port after the last rebind
}

// checkHandshake runs from periodic().
func (d *Daemon) checkHandshake(now time.Time) {
	d.mu.Lock()
	pm, applied, applyErr, mode := d.rt.peerMap, d.rt.applied, d.rt.applyErr, d.st.Mode
	d.mu.Unlock()
	if pm == nil || applied == nil || applyErr != "" || mode == ipc.ModeGateway || d.opt.NetmapFile != "" ||
		pm.Gateway == nil || pm.Gateway.KeepaliveSeconds <= 0 {
		// Without keepalive an idle tunnel has an old handshake by design: nothing to watch.
		d.resetHandshakeWatch("")
		return
	}
	stats, err := d.peerStats(pm)
	if err != nil || stats == nil {
		return
	}
	last := stats.LastHandshakeTime
	if !last.IsZero() && now.Sub(last) < handshakeStale {
		d.resetHandshakeWatch("handshake with the gateway recovered")
		return
	}

	d.mu.Lock()
	hs := &d.rt.hs
	if hs.staleSince.IsZero() {
		hs.staleSince = now
		hs.nextNudge = now
		if last.IsZero() {
			hs.nextNudge = now.Add(handshakeGrace) // just brought up: give the first handshake a chance
		}
		hs.nextRebind = hs.nextNudge.Add(handshakeRebindAfter)
		hs.backoff = Backoff{Min: 2 * time.Minute, Max: handshakeRebindMax}
	}
	rebind := !now.Before(hs.nextRebind)
	nudge := rebind || !now.Before(hs.nextNudge)
	first := nudge && hs.nudges == 0
	if rebind {
		hs.rebinds++
		hs.nextRebind = now.Add(hs.backoff.Next())
	}
	if nudge {
		hs.nudges++
		hs.nextNudge = now.Add(handshakeNudgeEvery)
	}
	rebinds := hs.rebinds
	d.mu.Unlock()

	iface := d.iface()
	age := "never"
	if !last.IsZero() {
		age = now.Sub(last).Round(time.Second).String()
	}
	if rebind {
		port, err := d.rebindListenPort(iface)
		if err != nil {
			d.log.Warn("rebinding the tunnel's UDP port failed", "iface", iface, "err", err)
		} else {
			d.mu.Lock()
			d.rt.hs.lastPort = port
			d.mu.Unlock()
			d.log.Warn("no handshake with the gateway: changed the tunnel's UDP port for a new NAT mapping",
				"iface", iface, "lastHandshake", age, "listenPort", port, "rebinds", rebinds)
			d.notify()
		}
	}
	if nudge {
		if first {
			d.log.Info("handshake with the gateway is stale, starting a new one", "iface", iface, "lastHandshake", age)
		}
		if err := d.nudgeHandshake(iface, stats.PublicKey, time.Duration(pm.Gateway.KeepaliveSeconds)*time.Second); err != nil {
			d.log.Warn("starting a handshake failed", "iface", iface, "err", err)
		}
	}
}

// resetHandshakeWatch clears the watchdog state, logging msg when it had been acting.
func (d *Daemon) resetHandshakeWatch(msg string) {
	d.mu.Lock()
	hs := d.rt.hs
	d.rt.hs = handshakeWatch{}
	d.mu.Unlock()
	if !hs.staleSince.IsZero() && msg != "" {
		d.log.Info(msg, "iface", d.iface(), "staleFor", d.deps.Now().Sub(hs.staleSince).Round(time.Second).String(),
			"rebinds", hs.rebinds)
		if hs.rebinds > 0 {
			d.notify()
		}
	}
}

// nudgeHandshake makes WireGuard send a keepalive now, which starts a handshake when there is no session:
// switching persistent keepalive off and on again sends one immediately (kernel and wireguard-go alike).
func (d *Daemon) nudgeHandshake(iface string, key wgtypes.Key, keepalive time.Duration) error {
	off := time.Duration(0)
	if err := d.deps.Host.ConfigureDevice(iface, wgtypes.Config{Peers: []wgtypes.PeerConfig{
		{PublicKey: key, UpdateOnly: true, PersistentKeepaliveInterval: &off}}}); err != nil {
		return err
	}
	return d.deps.Host.ConfigureDevice(iface, wgtypes.Config{Peers: []wgtypes.PeerConfig{
		{PublicKey: key, UpdateOnly: true, PersistentKeepaliveInterval: &keepalive}}})
}

// rebindListenPort moves the interface to a random free UDP port (listen-port 0) and returns the new one.
// Peers never pin their listen port in the map (only gateways do), so the next apply keeps it.
func (d *Daemon) rebindListenPort(iface string) (int, error) {
	zero := 0
	if err := d.deps.Host.ConfigureDevice(iface, wgtypes.Config{ListenPort: &zero}); err != nil {
		return 0, err
	}
	dev, err := d.deps.Host.Device(iface)
	if err != nil || dev == nil {
		return 0, err
	}
	return dev.ListenPort, nil
}

// handshakeError describes a stale gateway handshake for the status, "" while it is healthy.
func handshakeError(hs handshakeWatch, now time.Time) string {
	if hs.staleSince.IsZero() || now.Sub(hs.staleSince) < handshakeGrace {
		return ""
	}
	if hs.rebinds == 0 {
		return "no handshake with the gateway, retrying"
	}
	return fmt.Sprintf("no handshake with the gateway for %s; changed the UDP port %d× (now %d) — a NAT or firewall "+
		"on the way may drop the gateway's replies", now.Sub(hs.staleSince).Round(time.Second), hs.rebinds, hs.lastPort)
}
