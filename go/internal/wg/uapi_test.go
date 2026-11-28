package wg

import (
	"net"
	"net/netip"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn/bindtest"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/tuntest"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// The Windows host drives an in-process wireguard-go device through UAPI; this runs the same
// encoder/decoder against a real device (channel TUN and bind: no sockets, no interfaces).
func TestUAPIRoundTripWithWireguardGo(t *testing.T) {
	binds := bindtest.NewChannelBinds()
	dev := device.NewDevice(tuntest.NewChannelTUN().TUN(), binds[0], device.NewLogger(device.LogLevelSilent, ""))
	defer dev.Close()

	priv, _ := wgtypes.GeneratePrivateKey()
	peer1, _ := wgtypes.GeneratePrivateKey()
	peer2, _ := wgtypes.GeneratePrivateKey()
	port := 51820
	ka := 25 * time.Second
	cidr := func(s string) net.IPNet { _, n, _ := net.ParseCIDR(s); return *n }
	cfg := wgtypes.Config{
		PrivateKey: &priv, ListenPort: &port, ReplacePeers: true,
		Peers: []wgtypes.PeerConfig{
			{PublicKey: peer1.PublicKey(), Endpoint: &net.UDPAddr{IP: net.ParseIP("192.0.2.7"), Port: 51820},
				PersistentKeepaliveInterval: &ka, ReplaceAllowedIPs: true,
				AllowedIPs: []net.IPNet{cidr("10.42.42.0/24"), cidr("fd42::/64")}},
			{PublicKey: peer2.PublicKey(), Endpoint: &net.UDPAddr{IP: net.ParseIP("2001:db8::1"), Port: 4500},
				ReplaceAllowedIPs: true, AllowedIPs: []net.IPNet{cidr("192.168.88.0/24")}},
		},
	}
	if err := dev.IpcSet(uapiSetString(cfg)); err != nil {
		t.Fatalf("IpcSet: %v\n%s", err, uapiSetString(cfg))
	}
	got := mustGet(t, dev)
	// (bindtest's channel bind rewrites endpoint IPs to 127.0.0.1 and has its own listen port.)
	if got.PrivateKey != priv || got.PublicKey != priv.PublicKey() || got.Type != wgtypes.Userspace {
		t.Fatalf("device: %+v", got)
	}
	if len(got.Peers) != 2 {
		t.Fatalf("peers: %+v", got.Peers)
	}
	byKey := map[wgtypes.Key]wgtypes.Peer{}
	for _, p := range got.Peers {
		byKey[p.PublicKey] = p
	}
	p1 := byKey[peer1.PublicKey()]
	if p1.Endpoint.Port != 51820 || p1.PersistentKeepaliveInterval != ka || len(p1.AllowedIPs) != 2 ||
		p1.AllowedIPs[0].String() != "10.42.42.0/24" || p1.AllowedIPs[1].String() != "fd42::/64" || p1.ProtocolVersion != 1 {
		t.Fatalf("peer1: %+v", p1)
	}
	if p2 := byKey[peer2.PublicKey()]; p2.Endpoint.Port != 4500 || len(p2.AllowedIPs) != 1 {
		t.Fatalf("peer2: %+v", p2)
	}

	// What Apply does on a change: PlanDevice against the read-back device, then remove a peer.
	spec := Spec{Name: "wrn0", PrivateKey: priv, Peers: []PeerSpec{{
		PublicKey: peer1.PublicKey(), Endpoint: p1.Endpoint, Keepalive: ka,
		AllowedIPs: []netip.Prefix{netip.MustParsePrefix("10.42.42.0/24")},
	}}}
	plan, changed := PlanDevice(got, spec)
	if !changed {
		t.Fatal("PlanDevice: no change planned")
	}
	if err := dev.IpcSet(uapiSetString(plan)); err != nil {
		t.Fatalf("IpcSet plan: %v\n%s", err, uapiSetString(plan))
	}
	got = mustGet(t, dev)
	if len(got.Peers) != 1 || got.Peers[0].PublicKey != peer1.PublicKey() || len(got.Peers[0].AllowedIPs) != 1 {
		t.Fatalf("after plan: %+v", got.Peers)
	}
	if _, changed := PlanDevice(got, spec); changed {
		t.Fatal("PlanDevice: not idempotent against the UAPI read-back")
	}
}

func mustGet(t *testing.T, dev *device.Device) *wgtypes.Device {
	t.Helper()
	s, err := dev.IpcGet()
	if err != nil {
		t.Fatal(err)
	}
	d, err := parseUAPIGet("wrn0", s)
	if err != nil {
		t.Fatalf("parse: %v\n%s", err, s)
	}
	return d
}

func TestParseUAPIGetHandshakeAndErrors(t *testing.T) {
	k, _ := wgtypes.GeneratePrivateKey()
	pub := k.PublicKey()
	s := "public_key=" + hexOf(pub) + "\nlast_handshake_time_sec=1700000000\nlast_handshake_time_nsec=5\ntx_bytes=10\nrx_bytes=20\nerrno=0\n"
	d, err := parseUAPIGet("x", s)
	if err != nil {
		t.Fatal(err)
	}
	p := d.Peers[0]
	if p.LastHandshakeTime.Unix() != 1700000000 || p.LastHandshakeTime.Nanosecond() != 5 || p.TransmitBytes != 10 || p.ReceiveBytes != 20 {
		t.Fatalf("%+v", p)
	}
	if _, err := parseUAPIGet("x", "errno=22\n"); err == nil {
		t.Fatal("errno accepted")
	}
	if _, err := parseUAPIGet("x", "garbage\n"); err == nil {
		t.Fatal("malformed line accepted")
	}
}

func hexOf(k wgtypes.Key) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, 64)
	for _, b := range k {
		out = append(out, digits[b>>4], digits[b&15])
	}
	return string(out)
}
