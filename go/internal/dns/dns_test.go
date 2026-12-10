package dns

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"testing"

	mdns "github.com/miekg/dns"

	"github.com/devpatf/warrener/go/pkg/netmap"
)

func testServer(t *testing.T, upstream []string) *Server {
	s := NewServer(slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.mu.Lock()
	s.data = buildZones([]netmap.Zone{{Zone: "home.warrener.internal", Records: []netmap.Record{
		{Name: "cobalt", Type: "A", Value: "100.64.1.7"},
		{Name: "cobalt", Type: "AAAA", Value: "fd3a:12:34:100::7"},
		{Name: "nas", Type: "CNAME", Value: "cobalt.home.warrener.internal"},
		{Name: "ext", Type: "CNAME", Value: "example.org"},
		{Name: "@", Type: "A", Value: "100.64.0.1"},
	}}})
	s.upstream = upstream
	s.mu.Unlock()
	return s
}

func query(s *Server, name string, t uint16) *mdns.Msg {
	m := new(mdns.Msg)
	m.SetQuestion(mdns.Fqdn(name), t)
	return s.Resolve(context.Background(), m, "udp")
}

func TestZoneAnswers(t *testing.T) {
	s := testServer(t, nil)
	r := query(s, "Cobalt.Home.Warrener.Internal", mdns.TypeA)
	if r.Rcode != mdns.RcodeSuccess || !r.Authoritative || len(r.Answer) != 1 || r.Answer[0].(*mdns.A).A.String() != "100.64.1.7" {
		t.Errorf("A: %v", r)
	}
	r = query(s, "cobalt.home.warrener.internal", mdns.TypeAAAA)
	if len(r.Answer) != 1 || r.Answer[0].(*mdns.AAAA).AAAA.String() != "fd3a:12:34:100::7" {
		t.Errorf("AAAA: %v", r)
	}
	r = query(s, "nas.home.warrener.internal", mdns.TypeA)
	if len(r.Answer) != 2 || r.Answer[0].Header().Rrtype != mdns.TypeCNAME || r.Answer[1].(*mdns.A).A.String() != "100.64.1.7" {
		t.Errorf("CNAME chase: %v", r)
	}
	r = query(s, "ext.home.warrener.internal", mdns.TypeA)
	if len(r.Answer) != 1 || r.Answer[0].(*mdns.CNAME).Target != "example.org." {
		t.Errorf("external CNAME: %v", r)
	}
	r = query(s, "nope.home.warrener.internal", mdns.TypeA)
	if r.Rcode != mdns.RcodeNameError || len(r.Ns) != 1 {
		t.Errorf("NXDOMAIN: %v", r)
	}
	r = query(s, "cobalt.home.warrener.internal", mdns.TypeMX)
	if r.Rcode != mdns.RcodeSuccess || len(r.Answer) != 0 || len(r.Ns) != 1 {
		t.Errorf("NODATA: %v", r)
	}
	r = query(s, "home.warrener.internal", mdns.TypeA)
	if len(r.Answer) != 1 {
		t.Errorf("apex: %v", r)
	}
}

func TestForwarding(t *testing.T) {
	// Fake upstream on loopback.
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	up := &mdns.Server{PacketConn: pc, Handler: mdns.HandlerFunc(func(w mdns.ResponseWriter, r *mdns.Msg) {
		m := new(mdns.Msg)
		m.SetReply(r)
		m.Answer = append(m.Answer, &mdns.A{Hdr: mdns.RR_Header{Name: r.Question[0].Name, Rrtype: mdns.TypeA, Class: mdns.ClassINET, Ttl: 5}, A: net.ParseIP("93.184.216.34")})
		_ = w.WriteMsg(m)
	})}
	go func() { _ = up.ActivateAndServe() }()
	defer up.Shutdown()

	s := testServer(t, normalizeUpstreams([]string{"203.0.113.250:1", pc.LocalAddr().String()}))
	s.client.Timeout = 300e6
	r := query(s, "example.org", mdns.TypeA)
	if r.Rcode != mdns.RcodeSuccess || len(r.Answer) != 1 {
		t.Errorf("forwarded: %v", r)
	}
	s2 := testServer(t, nil)
	if r := query(s2, "example.org", mdns.TypeA); r.Rcode != mdns.RcodeServerFailure {
		t.Errorf("no upstream: %v", r)
	}
}

func TestNormalizeUpstreams(t *testing.T) {
	got := normalizeUpstreams([]string{"1.1.1.1", "system", "", "[2606:4700::1111]:53", "2606:4700::1001", "9.9.9.9:5353"})
	want := []string{"1.1.1.1:53", "[2606:4700::1111]:53", "[2606:4700::1001]:53", "9.9.9.9:5353"}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("got %v want %v", got, want)
		}
	}
}

func TestServeLoopback(t *testing.T) {
	s := testServer(t, nil)
	s.Port = 0
	srvs, err := s.listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		for _, x := range srvs {
			_ = x.Shutdown()
		}
	}()
	addr := srvs[0].PacketConn.LocalAddr().String()
	m := new(mdns.Msg)
	m.SetQuestion("cobalt.home.warrener.internal.", mdns.TypeA)
	r, _, err := (&mdns.Client{}).Exchange(m, addr)
	if err != nil || len(r.Answer) != 1 {
		t.Fatalf("udp: %v %v", r, err)
	}
	taddr := srvs[1].Listener.Addr().String()
	r, _, err = (&mdns.Client{Net: "tcp"}).Exchange(m, taddr)
	if err != nil || len(r.Answer) != 1 {
		t.Fatalf("tcp: %v %v", r, err)
	}
}

func TestSteeredUpstream(t *testing.T) {
	answer := func(ip string) (*mdns.Server, string) {
		pc, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		srv := &mdns.Server{PacketConn: pc, Handler: mdns.HandlerFunc(func(w mdns.ResponseWriter, r *mdns.Msg) {
			m := new(mdns.Msg)
			m.SetReply(r)
			m.Answer = append(m.Answer, &mdns.A{Hdr: mdns.RR_Header{Name: r.Question[0].Name, Rrtype: mdns.TypeA, Class: mdns.ClassINET, Ttl: 5}, A: net.ParseIP(ip)})
			_ = w.WriteMsg(m)
		})}
		go func() { _ = srv.ActivateAndServe() }()
		return srv, pc.LocalAddr().String()
	}
	gw, gwAddr := answer("192.0.2.1")
	defer gw.Shutdown()
	exit, exitAddr := answer("192.0.2.2")
	defer exit.Shutdown()

	s := NewServer(nil)
	s.Port = 0
	if err := s.Update(&netmap.GatewayDNS{Upstream: []string{gwAddr},
		Steer: []netmap.DNSSteer{{Src4: []string{"100.64.1.7/32"}, Src6: []string{"fd3a:12:34:101::7/128"}, Upstream: []string{exitAddr}}}}); err != nil {
		t.Fatal(err)
	}
	req := new(mdns.Msg)
	req.SetQuestion("example.org.", mdns.TypeA)
	for _, c := range []struct {
		client, want string
	}{{"100.64.1.7", "192.0.2.2"}, {"fd3a:12:34:101::7", "192.0.2.2"}, {"100.64.1.8", "192.0.2.1"}, {"", "192.0.2.1"}} {
		var a netip.Addr
		if c.client != "" {
			a = netip.MustParseAddr(c.client)
		}
		r := s.ResolveFrom(context.Background(), req, "udp", a)
		if len(r.Answer) != 1 || r.Answer[0].(*mdns.A).A.String() != c.want {
			t.Errorf("client %q: %v, want %s", c.client, r.Answer, c.want)
		}
	}
}
