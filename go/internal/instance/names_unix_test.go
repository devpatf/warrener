//go:build !windows && !darwin

package instance

type names struct{ stateDir, socket, unit string }

var (
	wantDefault = names{"/var/lib/warrener", "/run/warrener/wrn.sock", "wrn.service"}
	wantNamed   = names{"/var/lib/warrener-home-2", "/run/warrener-home-2/wrn.sock", "wrn@home-2.service"}
	// WARRENER_STATE_DIR → state dir of the instance home-2
	overrideEnv, overrideStateDir = "/data/wrn/", "/data/wrn-home-2"
)
