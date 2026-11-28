//go:build windows

package instance

import "os"

type names struct{ stateDir, socket, unit string }

var (
	programData = func() string {
		if p := os.Getenv("ProgramData"); p != "" {
			return p
		}
		return `C:\ProgramData`
	}()
	wantDefault = names{programData + `\Warrener`, `\\.\pipe\warrener`, "Warrener"}
	wantNamed   = names{programData + `\Warrener-home-2`, `\\.\pipe\warrener-home-2`, "Warrener-home-2"}
	// WARRENER_STATE_DIR → state dir of the instance home-2
	overrideEnv, overrideStateDir = `D:\wrn\`, `D:\wrn-home-2`
)
