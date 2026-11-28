//go:build windows

package instance

import (
	"os"
	"path/filepath"
)

// OS-specific names of the default instance: a named pipe (contracts §5, Windows) and the
// Windows service registered by `wrn service install`.
const (
	DefaultSocket = `\\.\pipe\warrener`
	DefaultUnit   = "Warrener"
)

// DefaultStateDir is %ProgramData%\Warrener (only SYSTEM and Administrators may read it).
func DefaultStateDir() string {
	base := os.Getenv("ProgramData")
	if base == "" {
		base = `C:\ProgramData`
	}
	return filepath.Join(base, "Warrener")
}

func namedSocket(name string) string { return DefaultSocket + "-" + name }

func namedUnit(name string) string { return DefaultUnit + "-" + name }
