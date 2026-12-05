package wg

import (
	"net/netip"
	"slices"
	"strings"
	"testing"
)

func TestMacCommands(t *testing.T) {
	v4 := netip.MustParsePrefix("10.42.42.7/32")
	v6 := netip.MustParsePrefix("fd42::7/128")
	for got, want := range map[string]string{
		strings.Join(macAddAddrArgs("utun5", v4), " "):                                            "ifconfig utun5 inet 10.42.42.7/32 10.42.42.7 alias",
		strings.Join(macAddAddrArgs("utun5", v6), " "):                                            "ifconfig utun5 inet6 fd42::7/128 alias",
		strings.Join(macDelAddrArgs("utun5", v4), " "):                                            "ifconfig utun5 inet 10.42.42.7 -alias",
		strings.Join(macDelAddrArgs("utun5", v6), " "):                                            "ifconfig utun5 inet6 fd42::7 -alias",
		strings.Join(macRouteArgs("add", "utun5", netip.MustParsePrefix("192.168.88.9/24")), " "): "route -q -n add -inet 192.168.88.0/24 -interface utun5",
		strings.Join(macRouteArgs("delete", "utun5", netip.MustParsePrefix("fd42:1::/64")), " "):  "route -q -n delete -inet6 fd42:1::/64 -interface utun5",
		strings.Join(macMTUArgs("utun5", 1380), " "):                                              "ifconfig utun5 mtu 1380 up",
	} {
		if got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}

func TestMacDefaultAndHostRoute(t *testing.T) {
	inet := `Routing tables

Internet:
Destination        Gateway            Flags               Netif Expire
0/1                link#21            UCSg                utun4
default            link#21            UCSIg               utun3
default            192.0.2.1          UGScg                 en0
127                127.0.0.1          UCS                   lo0
128.0/1            link#21            UCSg                utun4
`
	via, ok := parseMacDefault(inet, "utun4")
	if !ok || via != (macDefault{Gateway: "192.0.2.1", Netif: "en0"}) {
		t.Fatalf("parseMacDefault = %+v %v", via, ok)
	}
	if _, ok := parseMacDefault("Internet:\ndefault link#21 UCSIg utun4\n", "utun4"); ok {
		t.Error("only the tunnel's own default: no uplink")
	}
	ppp, _ := parseMacDefault("default link#9 UCS ppp0\n", "utun4")
	if ppp != (macDefault{Netif: "ppp0"}) {
		t.Errorf("interface route: %+v", ppp)
	}
	ep := netip.MustParseAddr("203.0.113.10")
	if got := macHostRouteArgs("add", ep, via); !slices.Equal(got, []string{"route", "-q", "-n", "add", "-inet", "203.0.113.10/32", "192.0.2.1"}) {
		t.Errorf("add = %q", got)
	}
	if got := macHostRouteArgs("add", ep, ppp); !slices.Equal(got, []string{"route", "-q", "-n", "add", "-inet", "203.0.113.10/32", "-interface", "ppp0"}) {
		t.Errorf("add via interface = %q", got)
	}
	ep6 := netip.MustParseAddr("2001:db8::10")
	if got := macHostRouteArgs("delete", ep6, macDefault{Gateway: "fe80::1%en0", Netif: "en0"}); !slices.Equal(got, []string{"route", "-q", "-n", "delete", "-inet6", "2001:db8::10/128"}) {
		t.Errorf("delete v6 = %q", got)
	}
}
