package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"runtime"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/fwcompat"
	"github.com/devpatf/warrener/go/internal/nft"
	"github.com/devpatf/warrener/go/internal/resolved"
	"github.com/devpatf/warrener/go/internal/router"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/version"
	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

func versionString() string { return version.Version }

// errNoGateway: the PeerMap has gateway: null (contract §4); not an error state.
var errNoGateway = errors.New("waiting for a gateway to be enrolled")

// applyEnvelope decodes and applies a map, then records the result.
func (d *Daemon) applyEnvelope(ctx context.Context, env *netmap.Envelope) {
	kind := env.Kind
	if kind == "" {
		kind = netmap.KindPeer
		if d.opt.Gateway {
			kind = netmap.KindGateway
		}
	}
	var err error
	var pm *netmap.PeerMap
	var gm *netmap.GatewayMap
	switch kind {
	case netmap.KindGateway:
		gm = &netmap.GatewayMap{}
		if err = json.Unmarshal(env.Map, gm); err == nil {
			err = d.applyGateway(ctx, gm)
		}
	case netmap.KindPeer:
		pm = &netmap.PeerMap{}
		if err = json.Unmarshal(env.Map, pm); err == nil {
			err = d.applyPeer(ctx, pm)
		}
	default:
		err = fmt.Errorf("unknown map kind %q", kind)
	}
	d.mu.Lock()
	repeated := err != nil && fmtErr(err) == d.rt.applyErr && errors.Is(err, wg.ErrOverlayConflict)
	d.mu.Unlock()
	if repeated {
		d.log.Debug("apply netmap: overlay conflict persists", "revision", env.Revision)
	} else if err != nil {
		d.log.Error("apply netmap", "revision", env.Revision, "err", err)
	} else {
		d.log.Info("netmap applied", "revision", env.Revision, "hash", short(env.Hash), "kind", kind)
	}
	d.mu.Lock()
	d.rt.applied = env
	d.rt.appliedKind = kind
	d.rt.peerMap, d.rt.gwMap = pm, gm
	d.rt.applyErr = fmtErr(err)
	if err == nil {
		d.rt.applyBackoff.Reset()
		d.rt.applyRetryAt = time.Time{}
	}
	d.mu.Unlock()
	_ = d.withState(func(st *state.State) {
		st.LastMap = env
		if pm != nil && pm.ExpiresAt != nil {
			t := *pm.ExpiresAt
			st.ExpiresAt = &t
		}
	})
}

// noteIPv4Only logs once when IPv6 is disabled on this host (the host sysctl is left alone).
func (d *Daemon) noteIPv4Only(v4only bool) {
	d.mu.Lock()
	first := v4only && !d.rt.v4OnlyWarned
	if v4only {
		d.rt.v4OnlyWarned = true
	}
	d.mu.Unlock()
	if first {
		d.log.Warn("IPv6 disabled on this host; running IPv4-only")
	}
}

// only4Addrs keeps the IPv4 entries of a list of addresses.
func only4Addrs(in []string) []string {
	out := []string{}
	for _, a := range in {
		if ip, err := netip.ParseAddr(a); err == nil && ip.Unmap().Is4() {
			out = append(out, a)
		}
	}
	return out
}

func short(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}

func (d *Daemon) privateKey() (wgtypes.Key, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.st.Key()
}

// applyPeer configures a machine/device from its PeerMap.
func (d *Daemon) applyPeer(ctx context.Context, m *netmap.PeerMap) error {
	key, err := d.privateKey()
	if err != nil {
		return err
	}
	iface := d.iface()
	addrs, err := netmap.ParsePrefixes(m.Interface.Addresses)
	if err != nil {
		return err
	}
	if m.Gateway == nil || m.Gateway.PublicKey == "" {
		// No gateway enrolled yet: keep the interface down, keep polling.
		if err := d.deps.Host.DeleteLink(iface); err != nil {
			d.log.Warn("delete interface", "err", err)
		}
		return errNoGateway
	}
	// Routing all traffic: the user's choice, while a policy allows it (contracts §4); with an exit profile only
	// once the gateway steers this peer (the map confirms the selection).
	d.mu.Lock()
	full, target := routeAllPlan(m, d.st.RouteAll, d.st.ExitProfile)
	advertiseExit, withdrawn := d.st.AdvertiseExit, d.rt.exitWithdrawn
	if !advertiseExit && m.Exit != nil && !withdrawn && d.opt.NetmapFile == "" {
		d.rt.exitWithdrawn = true
	}
	d.mu.Unlock()
	d.syncExitProfile(ctx, m, target)
	if !advertiseExit && m.Exit != nil && !withdrawn && d.opt.NetmapFile == "" {
		go d.syncExit(ctx, false, "") // the map still lists an exit node this machine no longer offers
	}
	ft, canFull := d.deps.Host.(wg.FullTunnel)
	var errs []error
	if full && !canFull {
		errs = append(errs, errors.New("routing all traffic is not supported on this platform"))
		full = false
	}
	var peers []wg.PeerSpec
	var allowed []netip.Prefix
	var endpoint netip.Addr
	if gw := m.Gateway; gw != nil {
		gwKey, err := wgtypes.ParseKey(gw.PublicKey)
		if err != nil {
			return fmt.Errorf("gateway public key: %w", err)
		}
		allowed, err = netmap.ParsePrefixes(gw.AllowedIPs)
		if err != nil {
			return err
		}
		for i := range allowed {
			allowed[i] = allowed[i].Masked()
		}
		var ep *net.UDPAddr
		if gw.Endpoint != "" {
			ep, err = net.ResolveUDPAddr("udp", gw.Endpoint)
			if err != nil {
				errs = append(errs, fmt.Errorf("resolve gateway endpoint: %w", err))
				ep = nil
			}
		}
		if ep != nil {
			if a, ok := netip.AddrFromSlice(ep.IP); ok {
				endpoint = a.Unmap()
			}
		}
		ka := time.Duration(gw.KeepaliveSeconds) * time.Second
		peerAllowed := allowed
		if full {
			peerAllowed = wg.DefaultRoutes(true) // the gateway answers for every address now
		}
		peers = []wg.PeerSpec{{PublicKey: gwKey, Endpoint: ep, Keepalive: ka, AllowedIPs: peerAllowed}}
	}
	routes := allowed
	if !d.opt.AcceptLocalOverlap {
		local, err := d.deps.Host.LocalSubnets(iface)
		if err != nil {
			d.log.Warn("list local subnets", "err", err)
		}
		var skipped []netip.Prefix
		routes, skipped = wg.FilterLocalOverlap(allowed, local)
		for _, s := range skipped {
			d.log.Info("not routing prefix that overlaps a local subnet (use --accept-local-overlap)", "prefix", s)
		}
	}
	routes = wg.RoutesOutsideAddresses(routes, addrs)
	routes, routeErr, err := d.checkOverlay(iface, addrs, routes)
	if err != nil {
		return err // our addresses belong to another tunnel: do not bring this one up
	}
	if routeErr != nil {
		errs = append(errs, routeErr)
	}
	if full {
		// After the filters: the default (or half) routes overlap every LAN and every other tunnel by design.
		routes = append(routes, ft.FullTunnelRoutes(true)...)
	}
	spec := wg.Spec{
		Name: iface, MTU: m.Interface.MTU, PrivateKey: key, Addresses: addrs, Routes: routes, Peers: peers,
	}
	res, err := wg.Apply(d.deps.Host, spec)
	d.mu.Lock()
	d.rt.userspace = res.Userspace
	d.mu.Unlock()
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	d.noteIPv4Only(res.IPv4Only)
	if res.Changed() {
		d.log.Info("interface updated", "iface", iface, "addrsAdded", res.AddedAddrs, "addrsRemoved", res.RemovedAddrs,
			"routesAdded", res.AddedRoutes, "routesRemoved", res.RemovedRoutes, "peerChanges", res.PeerChanges, "userspace", res.Userspace)
	}

	if canFull {
		if err := d.applyFullTunnel(ctx, ft, iface, full, endpoint, addrs, res.IPv4Only); err != nil {
			errs = append(errs, err)
		}
	}

	// Split DNS (full tunnel: every name).
	if d.deps.Resolved != nil {
		cfg := resolved.Config{}
		if m.DNS != nil {
			cfg = resolved.Config{Servers: m.DNS.Servers, Domains: m.DNS.SearchDomains, Default: full}
			if res.IPv4Only {
				cfg.Servers = only4Addrs(cfg.Servers)
			}
		}
		if err := d.deps.Resolved.Apply(ctx, iface, cfg); err != nil {
			d.mu.Lock()
			warned := d.rt.dnsWarned
			d.rt.dnsWarned = true
			d.mu.Unlock()
			if !warned || !errors.Is(err, resolved.ErrUnavailable) {
				d.log.Warn("split DNS", "err", err)
			}
		}
	}

	// Subnet router.
	approved := router.Approved(m)
	if err := d.router.Apply(ctx, iface, approved); err != nil {
		errs = append(errs, fmt.Errorf("subnet router: %w", err))
	}
	var cidrs []netip.Prefix
	for _, r := range approved {
		cidrs = append(cidrs, r.CIDR)
	}
	// Exit node (after the router: it keeps forwarding on even when the last route goes).
	exitOn, err := d.applyExitNode(ctx, iface, m, addrs, res.IPv4Only)
	if err != nil {
		errs = append(errs, err)
	}
	compat := fwcompat.RouterRules(iface, cidrs)
	if exitOn {
		d.mu.Lock()
		egress := d.st.ExitEgress
		d.mu.Unlock()
		compat = append(compat, fwcompat.ExitNodeRules(wg.ExitNodeDevice(iface), egress)...)
	}
	if err := d.compat.Ensure(ctx, compat); err != nil {
		d.log.Warn("forwarding may be blocked by the host firewall", "err", err)
	}
	return errors.Join(errs...)
}

// applyFullTunnel puts the default route through the tunnel (on) or takes it away (off); on Linux also the nft
// table that keeps strict reverse-path filtering happy and net.ipv4.conf.all.src_valid_mark (like wg-quick).
func (d *Daemon) applyFullTunnel(ctx context.Context, ft wg.FullTunnel, iface string, on bool, endpoint netip.Addr,
	addrs []netip.Prefix, v4only bool) error {
	d.mu.Lock()
	was, checked, hadTable := d.rt.fullTunnel, d.rt.fullTunnelChecked, d.rt.exitTable
	d.mu.Unlock()
	if !on && !was && checked {
		return nil // nothing to undo; don't list rules on every map
	}
	var errs []error
	if on {
		wg.SetTransportMarking(true) // before the default route moves: the daemon's own connections keep the uplink
	}
	if err := ft.SetFullTunnel(iface, wg.FullTunnelConfig{On: on, Endpoint: endpoint, IPv6: !v4only}); err != nil {
		errs = append(errs, fmt.Errorf("route all traffic: %w", err))
	}
	table := hadTable
	if runtime.GOOS == "linux" {
		name := d.opt.Instance.ExitTable()
		if on {
			if v, err := d.deps.Sysctl.Get(srcValidMark); err == nil && v != "1" {
				if err := d.deps.Sysctl.Set(srcValidMark, "1"); err != nil {
					d.log.Warn("strict reverse-path filtering may drop the tunnel's replies", "sysctl", srcValidMark, "err", err)
				}
			}
			own := addrs
			if v4only {
				own = only4Prefixes(addrs)
			}
			if err := d.deps.NFT.Apply(ctx, nft.RenderExit(name, iface, wg.FullTunnelMark(iface), own)); err != nil {
				errs = append(errs, fmt.Errorf("route all traffic: %w", err))
			} else {
				table = true
			}
		} else if hadTable || !checked {
			if err := d.deps.NFT.Apply(ctx, nft.RenderDelete(name)); err != nil && hadTable {
				errs = append(errs, err)
			} else {
				table = false
			}
		}
	}
	err := errors.Join(errs...)
	d.mu.Lock()
	d.rt.fullTunnel = on && err == nil
	d.rt.fullTunnelChecked = true
	d.rt.exitTable = table
	d.mu.Unlock()
	wg.SetTransportMarking(on) // on even after a partial failure: some of the full tunnel may be in place
	if on != was && err == nil {
		if on {
			d.log.Info("routing all traffic through the tunnel", "iface", iface, "endpoint", endpoint)
		} else {
			d.log.Info("routing only the overlay through the tunnel", "iface", iface)
		}
	}
	return err
}

// srcValidMark lets reverse-path filtering see the fwmark of the tunnel's replies.
const srcValidMark = "net.ipv4.conf.all.src_valid_mark"

func only4Prefixes(in []netip.Prefix) []netip.Prefix {
	var out []netip.Prefix
	for _, p := range in {
		if p.Addr().Is4() {
			out = append(out, p)
		}
	}
	return out
}

// applyGateway configures the hub from its GatewayMap.
func (d *Daemon) applyGateway(ctx context.Context, m *netmap.GatewayMap) error {
	key, err := d.privateKey()
	if err != nil {
		return err
	}
	now := d.deps.Now()
	iface := d.iface()
	addrs, err := netmap.ParsePrefixes(m.Interface.Addresses)
	if err != nil {
		return err
	}
	var errs []error
	var peers []wg.PeerSpec
	var all []netip.Prefix
	active := m.ActivePeers(now)
	for _, p := range active {
		k, err := wgtypes.ParseKey(p.PublicKey)
		if err != nil {
			errs = append(errs, fmt.Errorf("peer %s: %w", p.Name, err))
			continue
		}
		allowed, err := netmap.ParsePrefixes(p.AllowedIPs)
		if err != nil {
			errs = append(errs, fmt.Errorf("peer %s: %w", p.Name, err))
			continue
		}
		for i := range allowed {
			allowed[i] = allowed[i].Masked()
		}
		peers = append(peers, wg.PeerSpec{PublicKey: k, AllowedIPs: allowed})
		all = append(all, allowed...)
	}
	if pruned := len(m.Peers) - len(active); pruned > 0 {
		d.log.Info("expired peers not configured", "count", pruned)
	}
	gwRoutes, routeErr, err := d.checkOverlay(iface, addrs, wg.RoutesOutsideAddresses(all, addrs))
	if err != nil {
		return err
	}
	if routeErr != nil {
		errs = append(errs, routeErr)
	}
	spec := wg.Spec{
		Name: iface, MTU: m.Interface.MTU, PrivateKey: key, ListenPort: m.Interface.ListenPort,
		Addresses: addrs, Peers: peers, Routes: gwRoutes,
	}
	if err := d.fwd.Enable(true, true); err != nil {
		errs = append(errs, err)
	}
	res, err := wg.Apply(d.deps.Host, spec)
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	d.noteIPv4Only(res.IPv4Only)
	if err := d.applyGatewayExits(m, res.IPv4Only); err != nil {
		errs = append(errs, err)
	}
	// A host FORWARD chain with policy DROP (Docker, ufw) would drop wrn0 → wrn0 traffic
	// before `inet warrener` can accept it.
	if err := d.compat.Ensure(ctx, fwcompat.GatewayRules(iface, m.Firewall.Internet)); err != nil {
		d.log.Warn("forwarding may be blocked by the host firewall", "err", err)
	}
	if res.Changed() {
		d.log.Info("interface updated", "iface", iface, "peers", len(peers), "addrsAdded", res.AddedAddrs,
			"routesAdded", res.AddedRoutes, "routesRemoved", res.RemovedRoutes, "peerChanges", res.PeerChanges, "userspace", res.Userspace)
	}

	// Firewall: only replace the table when the rendered rules change.
	table := d.opt.Instance.GatewayTable()
	key0, err := nft.RenderGateway(nft.GatewayInput{Table: table, Interface: iface, Rules: m.Firewall.Rules,
		Internet: m.Firewall.Internet, Addresses: addrs, Exits: m.Exits})
	if err != nil {
		errs = append(errs, err)
	} else {
		d.mu.Lock()
		same := d.rt.nftKey == key0
		d.mu.Unlock()
		if !same {
			seed, err := nft.Counters(ctx, d.deps.NFT, table)
			if err != nil {
				d.log.Warn("read nft counters", "err", err)
			}
			script, _ := nft.RenderGateway(nft.GatewayInput{Table: table, Interface: iface, Rules: m.Firewall.Rules,
				Internet: m.Firewall.Internet, Addresses: addrs, Seed: seed, Exits: m.Exits})
			if err := d.deps.NFT.Apply(ctx, script); err != nil {
				errs = append(errs, err)
			} else {
				d.log.Info("nftables ruleset applied", "rules", len(m.Firewall.Rules))
				d.mu.Lock()
				d.rt.nftKey = key0
				d.mu.Unlock()
			}
		}
	}

	if d.deps.DNS != nil {
		dnsCfg := m.DNS
		if res.IPv4Only && dnsCfg != nil {
			c := *dnsCfg
			c.Listen = only4Addrs(c.Listen)
			dnsCfg = &c
		}
		if err := d.deps.DNS.Update(dnsCfg); err != nil {
			errs = append(errs, err)
		}
	}
	d.mu.Lock()
	d.rt.counterNames = nft.CounterPolicies(m.Firewall.Rules)
	d.rt.activePeers = activeKey(m, now)
	d.mu.Unlock()
	return errors.Join(errs...)
}

// teardown removes everything the daemon configured.
func (d *Daemon) teardown(ctx context.Context) {
	d.mu.Lock()
	pm, gm := d.rt.peerMap, d.rt.gwMap
	mode := d.st.Mode
	full, exitTable := d.rt.fullTunnel || !d.rt.fullTunnelChecked, d.rt.exitTable
	exitNode, gatewayExits := d.rt.exitNode, d.rt.gatewayExits
	d.rt = rtState{dnsWarned: d.rt.dnsWarned, v4OnlyWarned: d.rt.v4OnlyWarned}
	d.mu.Unlock()

	iface := d.iface()
	if ft, ok := d.deps.Host.(wg.FullTunnel); ok && full && mode != ipc.ModeGateway && !d.opt.Gateway {
		if err := ft.SetFullTunnel(iface, wg.FullTunnelConfig{}); err != nil {
			d.log.Warn("remove full-tunnel routing", "err", err)
		}
	}
	wg.SetTransportMarking(false)
	if exitTable {
		if err := d.deps.NFT.Apply(ctx, nft.RenderDelete(d.opt.Instance.ExitTable())); err != nil {
			d.log.Warn("remove nft table", "err", err)
		}
	}
	if d.deps.Resolved != nil {
		_ = d.deps.Resolved.Revert(ctx, iface)
	}
	if ex, ok := d.deps.Host.(wg.Exits); ok {
		if exitNode {
			d.removeExitNode(ctx, ex, wg.ExitNodeDevice(iface), d.opt.Instance.ExitNodeTable(), true)
		}
		if gatewayExits {
			if err := ex.SetGatewayExits(nil); err != nil {
				d.log.Warn("remove exit node links", "err", err)
			}
		}
	}
	if err := d.router.Teardown(ctx); err != nil && pm != nil && pm.Routes != nil {
		d.log.Warn("remove router table", "err", err)
	}
	d.compat.Remove(ctx)
	if d.opt.Gateway || mode == "gateway" || gm != nil {
		if d.deps.DNS != nil {
			d.deps.DNS.Close()
		}
		if err := d.deps.NFT.Apply(ctx, nft.RenderDelete(d.opt.Instance.GatewayTable())); err != nil {
			d.log.Warn("remove nft table", "err", err)
		}
	}
	if err := d.deps.Host.DeleteLink(iface); err != nil {
		d.log.Warn("delete interface", "iface", iface, "err", err)
	}
	if err := d.fwd.Restore(); err != nil {
		d.log.Warn("restore forwarding", "err", err)
	}
	d.log.Info("tunnel torn down", "iface", iface)
	d.notify()
}

// peerStats returns the device's gateway peer.
func (d *Daemon) peerStats(m *netmap.PeerMap) (*wgtypes.Peer, error) {
	if m.Gateway == nil {
		return nil, nil
	}
	dev, err := d.deps.Host.Device(d.iface())
	if err != nil || dev == nil {
		return nil, err
	}
	for i := range dev.Peers {
		if dev.Peers[i].PublicKey.String() == m.Gateway.PublicKey {
			return &dev.Peers[i], nil
		}
	}
	return nil, nil
}

func wgStatus(p wgtypes.Peer) api.WGPeerStatus {
	s := api.WGPeerStatus{PublicKey: p.PublicKey.String(), RxBytes: p.ReceiveBytes, TxBytes: p.TransmitBytes}
	if !p.LastHandshakeTime.IsZero() {
		s.LastHandshake = p.LastHandshakeTime.UTC().Format(time.RFC3339)
	}
	if p.Endpoint != nil {
		s.Endpoint = p.Endpoint.String()
	}
	return s
}

func (d *Daemon) policyCounters(ctx context.Context, names map[string]string) []api.PolicyCounter {
	cs, err := nft.Counters(ctx, d.deps.NFT, d.opt.Instance.GatewayTable())
	if err != nil {
		d.log.Debug("read nft counters", "err", err)
		return nil
	}
	var out []api.PolicyCounter
	for name, c := range cs {
		id, ok := names[name]
		if !ok {
			continue
		}
		out = append(out, api.PolicyCounter{PolicyID: id, Packets: c.Packets, Bytes: c.Bytes})
	}
	return out
}

// checkOverlay keeps a tunnel from taking addresses or routes another WireGuard interface on this host
// already owns (another wrn instance, wg-quick, …). What iface already has stays (first come, first served).
// Address conflicts fail the apply (and keep the interface down); route conflicts drop those routes and
// are returned as routeErr (reported in the status, not fatal). The apply is retried with backoff, so it
// heals once the other tunnel is gone.
func (d *Daemon) checkOverlay(iface string, addrs, routes []netip.Prefix) (keep []netip.Prefix, routeErr, err error) {
	tunnels, terr := d.deps.Host.Tunnels(iface)
	if terr != nil {
		d.log.Warn("list other tunnels (overlay conflict check skipped)", "err", terr)
		return routes, nil, nil
	}
	if len(tunnels) == 0 {
		return routes, nil, nil
	}
	curA, _ := d.deps.Host.Addresses(iface) // missing interface: nothing owned yet
	curR, _ := d.deps.Host.Routes(iface)
	chk := wg.CheckOverlay(addrs, routes, curA, curR, tunnels)
	if len(chk.AddrConflicts) > 0 {
		return nil, nil, chk.Err()
	}
	for _, c := range chk.RouteConflicts {
		d.log.Warn("not routing prefix owned by another tunnel", "prefix", c.Prefix, "tunnel", c.Tunnel, "owned", c.Owned)
	}
	return chk.Routes, chk.Err(), nil
}
