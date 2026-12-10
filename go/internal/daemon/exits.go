package daemon

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/nft"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

// Exit nodes and exit profiles (contracts §4: Exit profiles, Exit node, Exits).

// exitSync tracks keeping the server's exit-profile selection in step with the local choice.
type exitSync struct {
	inflight bool
	// failed is the key (target|map selection|offered) of a refused selection (403/404): not again until it changes.
	failed  string
	next    time.Time
	backoff Backoff
	err     string
}

// routeAllAllowed reports whether the map allows routing all traffic with the chosen way out.
func routeAllAllowed(m *netmap.PeerMap, profile string) bool {
	if m == nil {
		return false
	}
	if profile == "" {
		return m.Internet
	}
	return profileOffered(m, profile)
}

func profileOffered(m *netmap.PeerMap, profile string) bool {
	return slices.ContainsFunc(m.ExitProfiles, func(p netmap.ExitProfileRef) bool { return p.ID == profile })
}

// routeAllPlan decides whether to route all traffic now, and which selection the server should have.
func routeAllPlan(m *netmap.PeerMap, routeAll bool, profile string) (full bool, target string) {
	if routeAll && profile != "" {
		target = profile
	}
	full = routeAll && routeAllAllowed(m, profile) && (profile == "" || m.ExitProfile == profile)
	return full, target
}

// syncExitProfile puts the server's selection in step (PUT /exit-profile) without blocking the apply.
func (d *Daemon) syncExitProfile(ctx context.Context, m *netmap.PeerMap, target string) {
	if d.opt.NetmapFile != "" || m == nil {
		return
	}
	if m.ExitProfile == target {
		d.mu.Lock()
		d.rt.exitSync.err, d.rt.exitSync.failed = "", ""
		d.rt.exitSync.backoff.Reset()
		d.mu.Unlock()
		return
	}
	if target != "" && !profileOffered(m, target) {
		return // the server would refuse it; routing all traffic stays off for this choice
	}
	var offered []string
	for _, p := range m.ExitProfiles {
		offered = append(offered, p.ID)
	}
	key := target + "|" + m.ExitProfile + "|" + strings.Join(offered, ",")
	now := d.deps.Now()
	d.mu.Lock()
	es := &d.rt.exitSync
	if es.inflight || es.failed == key || now.Before(es.next) {
		d.mu.Unlock()
		return
	}
	es.inflight = true
	d.mu.Unlock()
	ag := d.agent()
	go func() {
		err := ag.PutExitProfile(ctx, target)
		d.mu.Lock()
		defer d.mu.Unlock()
		es := &d.rt.exitSync
		es.inflight = false
		switch {
		case err == nil:
			es.err = ""
			es.backoff.Reset()
			es.next = time.Time{}
			d.log.Info("exit profile selected", "profile", target)
		case api.StatusOf(err) == 403 || api.StatusOf(err) == 404:
			es.failed, es.err = key, err.Error()
			d.log.Warn("exit profile refused by the server", "profile", target, "err", err)
		default:
			if es.backoff.Min == 0 {
				es.backoff = Backoff{Min: 5 * time.Second, Max: 5 * time.Minute}
			}
			es.next = d.deps.Now().Add(es.backoff.Next())
			es.err = err.Error()
			d.log.Warn("selecting the exit profile failed, retrying", "profile", target, "err", err)
		}
	}()
}

// retryExitProfile is called periodically: a failed selection is retried after its backoff.
func (d *Daemon) retryExitProfile(ctx context.Context) {
	d.mu.Lock()
	m := d.rt.peerMap
	routeAll, profile := d.st.RouteAll, d.st.ExitProfile
	d.mu.Unlock()
	if m == nil {
		return
	}
	_, target := routeAllPlan(m, routeAll, profile)
	d.syncExitProfile(ctx, m, target)
}

// syncExit offers this machine as exit node (or withdraws it) once per session.
func (d *Daemon) syncExit(ctx context.Context, advertise bool, egress string) {
	ag := d.agent()
	err := retry(ctx, d.log, "advertise exit node", func() error {
		x, err := ag.PutExit(ctx, advertise, egress)
		if s := api.StatusOf(err); s >= 400 && s < 500 {
			return permanent(err)
		}
		if err == nil {
			if x != nil {
				d.log.Info("exit node advertised", "status", x.Status, "slot", x.Slot, "egress", x.Egress)
			} else {
				d.log.Info("exit node withdrawn")
			}
		}
		return err
	})
	if err != nil && ctx.Err() == nil {
		d.log.Error("exit node advertise failed", "err", err)
	}
}

// exitNodeLink turns the map's exit part into the GRE link (nil: not an approved exit node).
func exitNodeLink(iface string, m *netmap.PeerMap, addrs []netip.Prefix, v4only bool) (*wg.GRELink, error) {
	x := m.Exit
	if x == nil || x.Status != "approved" || x.Remote == "" {
		return nil, nil
	}
	var local netip.Addr
	for _, a := range addrs {
		if a.Addr().Is4() {
			local = a.Addr()
			break
		}
	}
	remote, err1 := netip.ParseAddr(x.Remote)
	a4, err2 := netip.ParseAddr(x.Local4)
	p4, err3 := netip.ParseAddr(x.Peer4)
	if err := errors.Join(err1, err2, err3); err != nil || !local.IsValid() {
		return nil, fmt.Errorf("exit node: invalid map: %v", err)
	}
	l := &wg.GRELink{Name: wg.ExitNodeDevice(iface), Local: local, Remote: remote, MTU: x.MTU, Addr4: a4, Peer4: p4}
	if !v4only {
		a6, e1 := netip.ParseAddr(x.Local6)
		p6, e2 := netip.ParseAddr(x.Peer6)
		if e1 == nil && e2 == nil {
			l.Addr6, l.Peer6 = a6, p6
		}
	}
	return l, nil
}

// applyExitNode configures (or removes) this machine's side of the exit node: GRE device, rules, nft table,
// forwarding and the DNS forwarder. It returns whether the exit node is on (for the iptables compat rules).
func (d *Daemon) applyExitNode(ctx context.Context, iface string, m *netmap.PeerMap, addrs []netip.Prefix, v4only bool) (bool, error) {
	link, err := exitNodeLink(iface, m, addrs, v4only)
	if err != nil {
		return false, err
	}
	d.mu.Lock()
	was, checked, egress := d.rt.exitNode, d.rt.exitNodeChecked, d.st.ExitEgress
	d.mu.Unlock()
	on := link != nil
	if !on && !was && checked {
		return false, nil
	}
	ex, ok := d.deps.Host.(wg.Exits)
	if !ok {
		d.mu.Lock()
		d.rt.exitNodeChecked = true
		d.mu.Unlock()
		if on {
			return false, errors.New("exit nodes are only supported on Linux")
		}
		return false, nil
	}
	dev := wg.ExitNodeDevice(iface)
	table := d.opt.Instance.ExitNodeTable()
	var errs []error
	if on {
		if err := d.fwd.Enable(true, link.Addr6.IsValid()); err != nil {
			errs = append(errs, err)
		}
		if err := ex.SetExitNode(dev, link); err != nil {
			errs = append(errs, fmt.Errorf("exit node: %w", err))
		} else {
			if err := d.deps.NFT.Apply(ctx, nft.RenderExitNode(nft.ExitNodeInput{Table: table, Interface: iface, Device: dev, Egress: egress})); err != nil {
				errs = append(errs, fmt.Errorf("exit node: %w", err))
			}
			if d.deps.ExitDNS != nil {
				listen := []string{link.Addr4.String()}
				if link.Addr6.IsValid() {
					listen = append(listen, link.Addr6.String())
				}
				if err := d.deps.ExitDNS.Update(&netmap.GatewayDNS{Listen: listen}); err != nil {
					errs = append(errs, fmt.Errorf("exit node DNS: %w", err))
				}
			}
		}
	} else if was {
		d.removeExitNode(ctx, ex, dev, table, was)
	} else {
		// First look after a start: a device left over from a crash goes (the table only matches that device).
		_ = ex.SetExitNode(dev, nil)
	}
	err = errors.Join(errs...)
	d.mu.Lock()
	d.rt.exitNode = on && err == nil
	d.rt.exitNodeChecked = true
	d.mu.Unlock()
	if on != was && err == nil {
		if on {
			d.log.Info("exit node on", "device", dev, "egress", egress, "remote", link.Remote)
		} else {
			d.log.Info("exit node off", "device", dev)
		}
	}
	return on && err == nil, err
}

// removeExitNode takes the exit node's pieces away (errors only matter when it was known to be on).
func (d *Daemon) removeExitNode(ctx context.Context, ex wg.Exits, dev, table string, was bool) {
	if d.deps.ExitDNS != nil {
		d.deps.ExitDNS.Close()
	}
	if err := ex.SetExitNode(dev, nil); err != nil && was {
		d.log.Warn("remove exit node", "err", err)
	}
	if err := d.deps.NFT.Apply(ctx, nft.RenderDelete(table)); err != nil && was {
		d.log.Warn("remove exit node table", "err", err)
	}
}

// gatewayExitLinks turns the GatewayMap's exits into GRE links.
func gatewayExitLinks(ex *netmap.GatewayExits, v4only bool) ([]wg.GRELink, error) {
	if ex == nil {
		return nil, nil
	}
	var out []wg.GRELink
	var errs []error
	for _, n := range ex.Nodes {
		local, e1 := netip.ParseAddr(n.Local)
		remote, e2 := netip.ParseAddr(n.Remote)
		a4, e3 := netip.ParseAddr(n.Local4)
		p4, e4 := netip.ParseAddr(n.Peer4)
		if err := errors.Join(e1, e2, e3, e4); err != nil {
			errs = append(errs, fmt.Errorf("exit node %s: %w", n.Name, err))
			continue
		}
		l := wg.GRELink{Name: wg.GatewayExitDevice(n.Slot), Slot: n.Slot, Local: local, Remote: remote, MTU: n.MTU, Addr4: a4, Peer4: p4}
		if !v4only {
			a6, e1 := netip.ParseAddr(n.Local6)
			p6, e2 := netip.ParseAddr(n.Peer6)
			if e1 == nil && e2 == nil {
				l.Addr6, l.Peer6 = a6, p6
			}
		}
		out = append(out, l)
	}
	return out, errors.Join(errs...)
}

// applyGatewayExits sets up (or removes) the gateway's GRE links, tables and rules.
func (d *Daemon) applyGatewayExits(m *netmap.GatewayMap, v4only bool) error {
	ex, ok := d.deps.Host.(wg.Exits)
	links, err := gatewayExitLinks(m.Exits, v4only)
	d.mu.Lock()
	had := d.rt.gatewayExits
	d.mu.Unlock()
	if !ok {
		if len(links) > 0 {
			return errors.Join(err, errors.New("exit nodes need a Linux gateway"))
		}
		return err
	}
	if len(links) == 0 && !had {
		return err
	}
	if len(links) > 0 {
		// Strict reverse-path filtering must see the exit marks of the replies (wg-quick does the same).
		if v, gerr := d.deps.Sysctl.Get(srcValidMark); gerr == nil && v != "1" {
			if serr := d.deps.Sysctl.Set(srcValidMark, "1"); serr != nil {
				d.log.Debug("could not set src_valid_mark", "err", serr)
			}
		}
	}
	serr := ex.SetGatewayExits(links)
	d.mu.Lock()
	d.rt.gatewayExits = len(links) > 0 || serr != nil
	d.mu.Unlock()
	if serr != nil {
		serr = fmt.Errorf("exit nodes: %w", serr)
	}
	return errors.Join(err, serr)
}

// exitNodeStatus is the exit-node part of the IPC status.
func (d *Daemon) exitNodeStatus(st *state.State, pm *netmap.PeerMap, rt *rtState) *ipc.ExitNode {
	if !st.AdvertiseExit && (pm == nil || pm.Exit == nil) {
		return nil
	}
	x := &ipc.ExitNode{Egress: st.ExitEgress}
	if pm != nil && pm.Exit != nil {
		x.Status = pm.Exit.Status
	}
	if rt.exitNode {
		if ex, ok := d.deps.Host.(wg.Exits); ok {
			up := ex.EgressUp(st.ExitEgress)
			x.EgressUp = &up
		}
	}
	return x
}
