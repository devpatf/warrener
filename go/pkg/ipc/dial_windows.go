//go:build windows

package ipc

import (
	"context"
	"net"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/ipc/namedpipe"
)

// DefaultSocket is the daemon's named pipe; override with $WARRENER_SOCKET.
const DefaultSocket = `\\.\pipe\warrener`

// PipeSecurity is the security descriptor of the daemon pipe: owned by Administrators (a pipe a normal
// user created first would fail Dial's owner check instead of receiving tokens), full access for SYSTEM
// and Administrators, read/write for interactively logged-on users (Warrener Desktop, `wrn`). This is the
// Windows counterpart of the socket's mode 0660 with group warrener. Remote clients are always rejected.
const PipeSecurity = "O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)"

// Dial connects to the daemon pipe and verifies that Administrators own it.
func Dial(ctx context.Context, pipe string) (net.Conn, error) {
	owner, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return nil, err
	}
	return (&namedpipe.DialConfig{ExpectedOwner: owner}).DialContext(ctx, pipe)
}
