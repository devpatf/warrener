//go:build windows

package ipc

import (
	"context"
	"net"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/ipc/namedpipe"
)

// DefaultSocket is the daemon's named pipe. WARRENER_SOCKET overrides it.
const DefaultSocket = `\\.\pipe\warrener`

// dialDaemon opens the pipe and refuses it unless Administrators own it: the daemon (LocalSystem)
// creates it that way, a pipe a normal user squatted on would otherwise receive the login tokens.
func dialDaemon(ctx context.Context, pipe string) (net.Conn, error) {
	owner, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return nil, err
	}
	return (&namedpipe.DialConfig{ExpectedOwner: owner}).DialContext(ctx, pipe)
}
