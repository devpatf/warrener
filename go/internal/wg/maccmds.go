package wg

import (
	"net/netip"
	"strconv"
)

// Commands the macOS host runs (ifconfig(8), route(8)), built here so they are unit-tested on any OS.
// utun interfaces are point-to-point: IPv4 addresses need a destination, which is the address itself
// (like wg-quick on macOS).

func macAddAddrArgs(ifname string, p netip.Prefix) []string {
	if p.Addr().Is4() {
		return []string{"ifconfig", ifname, "inet", p.String(), p.Addr().String(), "alias"}
	}
	return []string{"ifconfig", ifname, "inet6", p.String(), "alias"}
}

func macDelAddrArgs(ifname string, p netip.Prefix) []string {
	if p.Addr().Is4() {
		return []string{"ifconfig", ifname, "inet", p.Addr().String(), "-alias"}
	}
	return []string{"ifconfig", ifname, "inet6", p.Addr().String(), "-alias"}
}

func macRouteArgs(op, ifname string, p netip.Prefix) []string {
	fam := "-inet"
	if p.Addr().Is6() {
		fam = "-inet6"
	}
	return []string{"route", "-q", "-n", op, fam, p.Masked().String(), "-interface", ifname}
}

func macMTUArgs(ifname string, mtu int) []string {
	return []string{"ifconfig", ifname, "mtu", strconv.Itoa(mtu), "up"}
}
