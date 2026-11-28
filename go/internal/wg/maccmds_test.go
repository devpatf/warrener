package wg

import (
	"net/netip"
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
