// Package instance names everything one wrn daemon owns on a host, so several daemons (one per Warrener
// installation) can run side by side (docs/contracts.md §5): interface, state directory, socket, nftables
// tables, iptables comment, CLI credentials and systemd unit. The default instance ("") keeps the historic
// names (wrn0, /var/lib/warrener, /run/warrener/wrn.sock, …) so existing hosts are unaffected.
package instance

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Env selects the instance for the CLI and the daemon when --instance is not given.
const Env = "WARRENER_INSTANCE"

// Default names of the default instance.
const (
	DefaultInterface = "wrn0"
	DefaultStateDir  = "/var/lib/warrener"
	DefaultSocket    = "/run/warrener/wrn.sock"
	DefaultUnit      = "wrn.service"
	gatewayTable     = "warrener"
	routerTable      = "warrener_router"
	comment          = "warrener"
)

// MaxNameLen keeps "wrn-<name>" within the 15 characters Linux allows for interface names.
const MaxNameLen = 11

var nameRE = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?$`)

// Instance is one daemon's namespace on the host. The zero value is the default instance.
type Instance struct {
	Name string
}

// Parse validates a name ("" and "default" mean the default instance).
func Parse(name string) (Instance, error) {
	name = strings.TrimSpace(name)
	if name == "" || name == "default" {
		return Instance{}, nil
	}
	if len(name) > MaxNameLen || !nameRE.MatchString(name) {
		return Instance{}, fmt.Errorf("invalid instance name %q: 1-%d characters a-z, 0-9 and '-', not starting or ending with '-'", name, MaxNameLen)
	}
	if name == "0" {
		return Instance{}, fmt.Errorf("invalid instance name %q: reserved", name)
	}
	return Instance{Name: name}, nil
}

// FromEnv parses $WARRENER_INSTANCE.
func FromEnv() (Instance, error) { return Parse(os.Getenv(Env)) }

// IsDefault reports whether this is the default instance.
func (i Instance) IsDefault() bool { return i.Name == "" }

// String is the name shown to people ("default" for the default instance).
func (i Instance) String() string {
	if i.IsDefault() {
		return "default"
	}
	return i.Name
}

// Interface is the WireGuard interface (the agent decides it, not the server's map).
func (i Instance) Interface() string {
	if i.IsDefault() {
		return DefaultInterface
	}
	return "wrn-" + i.Name
}

// StateDir is the state directory: $WARRENER_STATE_DIR (or the default) for the default instance,
// "<that>-<name>" for a named one.
func (i Instance) StateDir() string {
	base := os.Getenv("WARRENER_STATE_DIR")
	if base == "" {
		base = DefaultStateDir
	}
	if i.IsDefault() {
		return base
	}
	return strings.TrimRight(base, "/") + "-" + i.Name
}

// Socket is the IPC socket: $WARRENER_SOCKET (or the default) for the default instance,
// /run/warrener-<name>/wrn.sock for a named one (its own systemd RuntimeDirectory).
func (i Instance) Socket() string {
	if i.IsDefault() {
		if s := os.Getenv("WARRENER_SOCKET"); s != "" {
			return s
		}
		return DefaultSocket
	}
	return filepath.Join("/run", "warrener-"+i.Name, "wrn.sock")
}

func (i Instance) suffix() string {
	if i.IsDefault() {
		return ""
	}
	return "_" + strings.ReplaceAll(i.Name, "-", "_")
}

// GatewayTable is the nftables table (family inet) of the gateway policies.
func (i Instance) GatewayTable() string { return gatewayTable + i.suffix() }

// RouterTable is the nftables table (family inet) of the subnet router's masquerade.
func (i Instance) RouterTable() string { return routerTable + i.suffix() }

// Comment tags the iptables compat rules, so an instance only ever removes its own.
func (i Instance) Comment() string {
	if i.IsDefault() {
		return comment
	}
	return comment + ":" + i.Name
}

// CredentialsFile is the CLI admin login's file name in ~/.config/warrener/.
func (i Instance) CredentialsFile() string {
	if i.IsDefault() {
		return "credentials.json"
	}
	return "credentials-" + i.Name + ".json"
}

// Unit is the systemd unit running this instance.
func (i Instance) Unit() string {
	if i.IsDefault() {
		return DefaultUnit
	}
	return "wrn@" + i.Name + ".service"
}

// IsWarrenerInterface reports whether name looks like a wrn interface (any instance).
func IsWarrenerInterface(name string) bool {
	return name == DefaultInterface || strings.HasPrefix(name, "wrn-")
}

// FromInterface maps a wrn interface back to its instance (ok=false for other interfaces).
func FromInterface(name string) (Instance, bool) {
	if name == DefaultInterface {
		return Instance{}, true
	}
	if n, ok := strings.CutPrefix(name, "wrn-"); ok {
		if in, err := Parse(n); err == nil && !in.IsDefault() {
			return in, true
		}
	}
	return Instance{}, false
}
