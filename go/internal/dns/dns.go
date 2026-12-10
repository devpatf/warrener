// Package dns is the gateway's embedded resolver: authoritative for the
// network zones from the GatewayMap, forwarding everything else upstream.
package dns

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	mdns "github.com/miekg/dns"

	"github.com/devpatf/warrener/go/pkg/netmap"
)

const ttl = 60

// zoneData is an immutable snapshot of the authoritative data.
type zoneData struct {
	zones   []string                       // FQDNs, longest first
	records map[string]map[uint16][]string // fqdn → type → values
}

func buildZones(zs []netmap.Zone) *zoneData {
	zd := &zoneData{records: map[string]map[uint16][]string{}}
	for _, z := range zs {
		zone := mdns.CanonicalName(z.Zone)
		if zone == "." {
			continue
		}
		zd.zones = append(zd.zones, zone)
		for _, r := range z.Records {
			name := strings.TrimSuffix(strings.TrimSpace(r.Name), ".")
			var fqdn string
			switch {
			case name == "" || name == "@":
				fqdn = zone
			case strings.HasSuffix(mdns.CanonicalName(name), zone) && strings.Contains(r.Name, "."):
				fqdn = mdns.CanonicalName(name)
			default:
				fqdn = mdns.CanonicalName(name + "." + zone)
			}
			t, ok := mdns.StringToType[strings.ToUpper(r.Type)]
			if !ok {
				continue
			}
			if zd.records[fqdn] == nil {
				zd.records[fqdn] = map[uint16][]string{}
			}
			zd.records[fqdn][t] = append(zd.records[fqdn][t], r.Value)
		}
	}
	slices.SortFunc(zd.zones, func(a, b string) int { return len(b) - len(a) })
	return zd
}

func (zd *zoneData) zoneFor(name string) string {
	for _, z := range zd.zones {
		if mdns.IsSubDomain(z, name) {
			return z
		}
	}
	return ""
}

// Server answers zone queries and forwards the rest.
type Server struct {
	Log *slog.Logger
	// Port to listen on (default 53).
	Port int
	// ResolvConf is read for upstreams when the map has none.
	ResolvConf string

	mu       sync.RWMutex
	data     *zoneData
	upstream []string
	steer    []steerEntry
	servers  map[string][]*mdns.Server // listen addr → udp+tcp
	client   *mdns.Client
}

// steerEntry sends the other names of some clients to their own upstreams (exit profiles with DNS through an exit
// node, GatewayMap dns.steer).
type steerEntry struct {
	src      []netip.Prefix
	upstream []string
}

func buildSteer(in []netmap.DNSSteer) []steerEntry {
	var out []steerEntry
	for _, s := range in {
		var e steerEntry
		for _, c := range append(append([]string{}, s.Src4...), s.Src6...) {
			if p, err := netmap.ParsePrefix(c); err == nil {
				e.src = append(e.src, p.Masked())
			}
		}
		e.upstream = normalizeUpstreams(s.Upstream)
		if len(e.src) > 0 && len(e.upstream) > 0 {
			out = append(out, e)
		}
	}
	return out
}

// NewServer returns an idle server.
func NewServer(log *slog.Logger) *Server {
	if log == nil {
		log = slog.Default()
	}
	return &Server{
		Log:        log,
		Port:       53,
		ResolvConf: "/etc/resolv.conf",
		data:       &zoneData{records: map[string]map[uint16][]string{}},
		servers:    map[string][]*mdns.Server{},
		client:     &mdns.Client{Timeout: 4 * time.Second},
	}
}

// Update replaces zone data and upstreams and (re)binds listeners. Listen
// addresses that fail to bind are reported but don't stop the others.
func (s *Server) Update(cfg *netmap.GatewayDNS) error {
	if cfg == nil {
		cfg = &netmap.GatewayDNS{}
	}
	up := normalizeUpstreams(cfg.Upstream)
	if len(up) == 0 {
		up = s.systemUpstreams(cfg.Listen)
	}
	s.mu.Lock()
	s.data = buildZones(cfg.Zones)
	s.upstream = up
	s.steer = buildSteer(cfg.Steer)
	s.mu.Unlock()
	return s.bind(cfg.Listen)
}

// Handler exposes the query handler (tests).
func (s *Server) Handler() mdns.Handler { return mdns.HandlerFunc(s.serveDNS) }

func normalizeUpstreams(in []string) []string {
	var out []string
	for _, u := range in {
		u = strings.TrimSpace(u)
		if u == "" || u == "system" {
			continue
		}
		if _, _, err := net.SplitHostPort(u); err != nil {
			u = net.JoinHostPort(strings.Trim(u, "[]"), "53")
		}
		out = append(out, u)
	}
	return out
}

func (s *Server) systemUpstreams(listen []string) []string {
	cc, err := mdns.ClientConfigFromFile(s.ResolvConf)
	if err != nil {
		s.Log.Warn("dns: no upstream resolvers", "err", err)
		return nil
	}
	self := map[string]bool{}
	for _, l := range listen {
		self[l] = true
	}
	var out []string
	for _, ns := range cc.Servers {
		if self[ns] {
			continue // avoid forwarding loops to ourselves
		}
		out = append(out, net.JoinHostPort(ns, cc.Port))
	}
	return out
}

func (s *Server) bind(listen []string) error {
	want := map[string]bool{}
	for _, l := range listen {
		a, err := netip.ParseAddr(l)
		if err != nil {
			continue
		}
		want[net.JoinHostPort(a.String(), fmt.Sprint(s.Port))] = true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for addr, srvs := range s.servers {
		if !want[addr] {
			for _, srv := range srvs {
				_ = srv.Shutdown()
			}
			delete(s.servers, addr)
		}
	}
	var errs []error
	for addr := range want {
		if _, ok := s.servers[addr]; ok {
			continue
		}
		srvs, err := s.listen(addr)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		s.servers[addr] = srvs
		s.Log.Info("dns: listening", "addr", addr)
	}
	return errors.Join(errs...)
}

func (s *Server) listen(addr string) ([]*mdns.Server, error) {
	pc, err := net.ListenPacket("udp", addr)
	if err != nil {
		return nil, fmt.Errorf("dns listen udp %s: %w", addr, err)
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		pc.Close()
		return nil, fmt.Errorf("dns listen tcp %s: %w", addr, err)
	}
	h := s.Handler()
	u := &mdns.Server{PacketConn: pc, Handler: h}
	t := &mdns.Server{Listener: ln, Handler: h}
	for _, srv := range []*mdns.Server{u, t} {
		go func(srv *mdns.Server) {
			if err := srv.ActivateAndServe(); err != nil {
				s.Log.Debug("dns: server stopped", "addr", addr, "err", err)
			}
		}(srv)
	}
	return []*mdns.Server{u, t}, nil
}

// Close stops all listeners.
func (s *Server) Close() {
	_ = s.bind(nil)
}

func (s *Server) serveDNS(w mdns.ResponseWriter, req *mdns.Msg) {
	var client netip.Addr
	if ap, err := netip.ParseAddrPort(w.RemoteAddr().String()); err == nil {
		client = ap.Addr().Unmap()
	}
	resp := s.ResolveFrom(context.Background(), req, w.RemoteAddr().Network(), client)
	_ = w.WriteMsg(resp)
}

// Resolve answers req (exposed for tests).
func (s *Server) Resolve(ctx context.Context, req *mdns.Msg, network string) *mdns.Msg {
	return s.ResolveFrom(ctx, req, network, netip.Addr{})
}

// ResolveFrom answers req from client: names outside the zones go to the client's steered upstreams, if any.
func (s *Server) ResolveFrom(ctx context.Context, req *mdns.Msg, network string, client netip.Addr) *mdns.Msg {
	if len(req.Question) != 1 {
		m := new(mdns.Msg)
		m.SetRcode(req, mdns.RcodeFormatError)
		return m
	}
	q := req.Question[0]
	name := mdns.CanonicalName(q.Name)
	s.mu.RLock()
	data, upstream := s.data, s.upstream
	if client.IsValid() {
	steer:
		for _, e := range s.steer {
			for _, p := range e.src {
				if p.Contains(client) {
					upstream = e.upstream
					break steer
				}
			}
		}
	}
	s.mu.RUnlock()

	if zone := data.zoneFor(name); zone != "" {
		return answerZone(req, data, zone, name, q.Qtype)
	}
	return s.forward(ctx, req, upstream, network)
}

func answerZone(req *mdns.Msg, data *zoneData, zone, name string, qtype uint16) *mdns.Msg {
	m := new(mdns.Msg)
	m.SetReply(req)
	m.Authoritative = true
	m.RecursionAvailable = true
	seen := map[string]bool{}
	cur := name
	for depth := 0; depth < 8; depth++ {
		recs := data.records[cur]
		if recs == nil {
			if cur == name {
				if cur != zone {
					m.Rcode = mdns.RcodeNameError
				}
				m.Ns = []mdns.RR{soa(zone)}
			}
			return m
		}
		if cn, ok := recs[mdns.TypeCNAME]; ok && qtype != mdns.TypeCNAME && len(cn) > 0 {
			target := mdns.CanonicalName(cn[0])
			m.Answer = append(m.Answer, &mdns.CNAME{Hdr: hdr(cur, mdns.TypeCNAME), Target: target})
			if seen[target] || data.zoneFor(target) != zone {
				return m
			}
			seen[target] = true
			cur = target
			continue
		}
		for _, v := range recs[qtype] {
			if rr := makeRR(cur, qtype, v); rr != nil {
				m.Answer = append(m.Answer, rr)
			}
		}
		if len(m.Answer) == 0 {
			m.Ns = []mdns.RR{soa(zone)}
		}
		return m
	}
	return m
}

func hdr(name string, t uint16) mdns.RR_Header {
	return mdns.RR_Header{Name: name, Rrtype: t, Class: mdns.ClassINET, Ttl: ttl}
}

func makeRR(name string, t uint16, v string) mdns.RR {
	switch t {
	case mdns.TypeA:
		ip := net.ParseIP(v).To4()
		if ip == nil {
			return nil
		}
		return &mdns.A{Hdr: hdr(name, t), A: ip}
	case mdns.TypeAAAA:
		ip := net.ParseIP(v)
		if ip == nil || ip.To4() != nil {
			return nil
		}
		return &mdns.AAAA{Hdr: hdr(name, t), AAAA: ip}
	case mdns.TypeCNAME:
		return &mdns.CNAME{Hdr: hdr(name, t), Target: mdns.CanonicalName(v)}
	}
	return nil
}

func soa(zone string) mdns.RR {
	return &mdns.SOA{Hdr: hdr(zone, mdns.TypeSOA), Ns: "ns." + zone, Mbox: "hostmaster." + zone,
		Serial: 1, Refresh: 3600, Retry: 600, Expire: 86400, Minttl: ttl}
}

func (s *Server) forward(ctx context.Context, req *mdns.Msg, upstream []string, network string) *mdns.Msg {
	if len(upstream) == 0 {
		m := new(mdns.Msg)
		m.SetRcode(req, mdns.RcodeServerFailure)
		return m
	}
	for _, u := range upstream {
		c := *s.client
		if network == "tcp" {
			c.Net = "tcp"
		}
		resp, _, err := c.ExchangeContext(ctx, req, u)
		if err == nil && resp != nil && resp.Truncated && c.Net != "tcp" {
			c.Net = "tcp"
			resp, _, err = c.ExchangeContext(ctx, req, u)
		}
		if err == nil && resp != nil {
			resp.Id = req.Id
			return resp
		}
		s.Log.Debug("dns: upstream failed", "upstream", u, "err", err)
	}
	m := new(mdns.Msg)
	m.SetRcode(req, mdns.RcodeServerFailure)
	return m
}
