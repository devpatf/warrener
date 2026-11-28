//go:build !windows && !darwin

package daemon

import (
	"bufio"
	"os"
	"runtime"
	"strings"
)

// sysInfo returns the hostname and a human OS description.
func sysInfo() (hostname, osName string) {
	hostname, _ = os.Hostname()
	osName = runtime.GOOS
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return hostname, osName
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "PRETTY_NAME="); ok {
			if v = strings.Trim(v, `"'`); v != "" {
				osName = v
			}
		}
	}
	return hostname, osName
}
