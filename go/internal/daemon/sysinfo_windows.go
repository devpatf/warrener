//go:build windows

package daemon

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/windows/registry"
)

// sysInfo returns the hostname and e.g. "Windows 11 Pro 24H2 (26100)".
func sysInfo() (hostname, osName string) {
	hostname, _ = os.Hostname()
	osName = "Windows"
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion`, registry.QUERY_VALUE)
	if err != nil {
		return hostname, osName
	}
	defer k.Close()
	product, _, _ := k.GetStringValue("ProductName")
	display, _, _ := k.GetStringValue("DisplayVersion")
	build, _, _ := k.GetStringValue("CurrentBuildNumber")
	return hostname, windowsName(product, display, build)
}

// windowsName fixes up ProductName, which still says "Windows 10" on Windows 11 (build 22000+).
func windowsName(product, display, build string) string {
	if product == "" {
		product = "Windows"
	}
	if n, err := strconv.Atoi(build); err == nil && n >= 22000 {
		product = strings.Replace(product, "Windows 10", "Windows 11", 1)
	}
	s := product
	if display != "" {
		s += " " + display
	}
	if build != "" {
		s += " (" + build + ")"
	}
	return s
}
