package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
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
	if err != nil {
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
	iface := m.InterfaceName()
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
	var errs []error
	var peers []wg.PeerSpec
	var allowed []netip.Prefix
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
		ka := time.Duration(gw.KeepaliveSeconds) * time.Second
		peers = []wg.PeerSpec{{PublicKey: gwKey, Endpoint: ep, Keepalive: ka, AllowedIPs: allowed}}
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

	// Split DNS.
	if d.deps.Resolved != nil {
		cfg := resolved.Config{}
		if m.DNS != nil {
			cfg = resolved.Config{Servers: m.DNS.Servers, Domains: m.DNS.SearchDomains}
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
	if err := d.compat.Ensure(ctx, fwcompat.RouterRules(iface, cidrs)); err != nil {
		d.log.Warn("forwarding may be blocked by the host firewall", "err", err)
	}
	return errors.Join(errs...)
}

// applyGateway configures the hub from its GatewayMap.
func (d *Daemon) applyGateway(ctx context.Context, m *netmap.GatewayMap) error {
	key, err := d.privateKey()
	if err != nil {
		return err
	}
	now := d.deps.Now()
	iface := m.InterfaceName()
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
	spec := wg.Spec{
		Name: iface, MTU: m.Interface.MTU, PrivateKey: key, ListenPort: m.Interface.ListenPort,
		Addresses: addrs, Peers: peers, Routes: wg.RoutesOutsideAddresses(all, addrs),
	}
	if err := d.fwd.Enable(true, true); err != nil {
		errs = append(errs, err)
	}
	res, err := wg.Apply(d.deps.Host, spec)
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	d.noteIPv4Only(res.IPv4Only)
	// A host FORWARD chain with policy DROP (Docker, ufw) would drop wrn0 → wrn0 traffic
	// before `inet warrener` can accept it.
	if err := d.compat.Ensure(ctx, fwcompat.GatewayRules(iface)); err != nil {
		d.log.Warn("forwarding may be blocked by the host firewall", "err", err)
	}
	if res.Changed() {
		d.log.Info("interface updated", "iface", iface, "peers", len(peers), "addrsAdded", res.AddedAddrs,
			"routesAdded", res.AddedRoutes, "routesRemoved", res.RemovedRoutes, "peerChanges", res.PeerChanges, "userspace", res.Userspace)
	}

	// Firewall: only replace the table when the rendered rules change.
	key0, err := nft.RenderGateway(nft.GatewayInput{Interface: iface, Rules: m.Firewall.Rules})
	if err != nil {
		errs = append(errs, err)
	} else {
		d.mu.Lock()
		same := d.rt.nftKey == key0
		d.mu.Unlock()
		if !same {
			seed, err := nft.Counters(ctx, d.deps.NFT, nft.GatewayTable)
			if err != nil {
				d.log.Warn("read nft counters", "err", err)
			}
			script, _ := nft.RenderGateway(nft.GatewayInput{Interface: iface, Rules: m.Firewall.Rules, Seed: seed})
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
	d.rt = rtState{dnsWarned: d.rt.dnsWarned, v4OnlyWarned: d.rt.v4OnlyWarned}
	d.mu.Unlock()

	iface := netmap.DefaultInterface
	if pm != nil {
		iface = pm.InterfaceName()
	} else if gm != nil {
		iface = gm.InterfaceName()
	}
	if d.deps.Resolved != nil {
		_ = d.deps.Resolved.Revert(ctx, iface)
	}
	if err := d.router.Teardown(ctx); err != nil && pm != nil && pm.Routes != nil {
		d.log.Warn("remove router table", "err", err)
	}
	d.compat.Remove(ctx)
	if mode == "gateway" || gm != nil {
		if d.deps.DNS != nil {
			d.deps.DNS.Close()
		}
		if err := d.deps.NFT.Apply(ctx, nft.RenderDelete(nft.GatewayTable)); err != nil {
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
	dev, err := d.deps.Host.Device(m.InterfaceName())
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
	cs, err := nft.Counters(ctx, d.deps.NFT, nft.GatewayTable)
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
