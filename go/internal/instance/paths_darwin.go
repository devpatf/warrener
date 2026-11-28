//go:build darwin

package instance

import "path/filepath"

// OS-specific names of the default instance on macOS: the socket under /var/run (macOS has no /run) and the
// launchd label of the LaunchDaemon `wrn service install` registers.
const (
	DefaultSocket = "/var/run/warrener/wrn.sock"
	DefaultUnit   = "dev.farnkopf.warrener.wrn"
)

// DefaultStateDir is the default instance's state directory (root only, mode 0700).
func DefaultStateDir() string { return "/Library/Application Support/Warrener" }

func namedSocket(name string) string { return filepath.Join("/var/run", "warrener-"+name, "wrn.sock") }

func namedUnit(name string) string { return DefaultUnit + "-" + name }
