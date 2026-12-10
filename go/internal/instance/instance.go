// Package instance names everything one wrn daemon owns on a host, so several daemons (one per Warrener
// installation) can run side by side (docs/contracts.md §5): interface, state directory, socket, nftables
// tables, iptables comment, CLI credentials and systemd unit. The default instance ("") keeps the historic
// names (wrn0, /var/lib/warrener, /run/warrener/wrn.sock, …) so existing hosts are unaffected.
package instance

import (
	"fmt"
	"os"
	"regexp"
	"strings"
)

// Env selects the instance for the CLI and the daemon when --instance is not given.
const Env = "WARRENER_INSTANCE"

// Default names of the default instance (the OS-specific ones are in paths_*.go).
const (
	DefaultInterface = "wrn0"
	gatewayTable     = "warrener"
	routerTable      = "warrener_router"
	exitTable        = "warrener_exit"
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
		base = DefaultStateDir()
	}
	if i.IsDefault() {
		return base
	}
	return strings.TrimRight(base, `/\`) + "-" + i.Name
}

// Socket is the IPC endpoint: $WARRENER_SOCKET (or the default) for the default instance,
// /run/warrener-<name>/wrn.sock for a named one (its own systemd RuntimeDirectory). On Windows it is
// the named pipe \\.\pipe\warrener (\\.\pipe\warrener-<name>).
func (i Instance) Socket() string {
	if i.IsDefault() {
		if s := os.Getenv("WARRENER_SOCKET"); s != "" {
			return s
		}
		return DefaultSocket
	}
	return namedSocket(i.Name)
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

// ExitTable is the nftables table (family inet) of a peer routing all traffic through the tunnel (Linux).
func (i Instance) ExitTable() string { return exitTable + i.suffix() }

// ExitNodeTable is the nftables table of an exit node (contracts §4 Exit node).
func (i Instance) ExitNodeTable() string { return "warrener_exitnode" + i.suffix() }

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

// Unit is the service running this instance: the systemd unit (wrn.service, wrn@<name>.service) or,
// on Windows, the service name (Warrener, Warrener-<name>).
func (i Instance) Unit() string {
	if i.IsDefault() {
		return DefaultUnit
	}
	return namedUnit(i.Name)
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
