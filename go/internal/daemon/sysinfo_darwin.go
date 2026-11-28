package daemon

import (
	"os"
	"os/exec"
	"strings"
)

// sysInfo returns the hostname and e.g. "macOS 15.1 (24B83)".
func sysInfo() (hostname, osName string) {
	hostname, _ = os.Hostname()
	hostname = strings.TrimSuffix(hostname, ".local")
	return hostname, macName(swVers("-productName"), swVers("-productVersion"), swVers("-buildVersion"))
}

func swVers(flag string) string {
	out, err := exec.Command("/usr/bin/sw_vers", flag).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
