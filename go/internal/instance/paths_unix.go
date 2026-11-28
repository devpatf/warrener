//go:build !windows && !darwin

package instance

import "path/filepath"

// OS-specific names of the default instance.
const (
	DefaultSocket = "/run/warrener/wrn.sock"
	DefaultUnit   = "wrn.service"
)

// DefaultStateDir is the default instance's state directory.
func DefaultStateDir() string { return "/var/lib/warrener" }

func namedSocket(name string) string { return filepath.Join("/run", "warrener-"+name, "wrn.sock") }

func namedUnit(name string) string { return "wrn@" + name + ".service" }
