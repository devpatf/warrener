//go:build darwin

package instance

type names struct{ stateDir, socket, unit string }

var (
	wantDefault = names{"/Library/Application Support/Warrener", "/var/run/warrener/wrn.sock", "dev.farnkopf.warrener.wrn"}
	wantNamed   = names{"/Library/Application Support/Warrener-home-2", "/var/run/warrener-home-2/wrn.sock", "dev.farnkopf.warrener.wrn-home-2"}
	// WARRENER_STATE_DIR → state dir of the instance home-2
	overrideEnv, overrideStateDir = "/data/wrn/", "/data/wrn-home-2"
)
