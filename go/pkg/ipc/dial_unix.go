//go:build !windows

package ipc

import (
	"context"
	"net"
)

// DefaultSocket is the daemon socket path; override with $WARRENER_SOCKET.
const DefaultSocket = "/run/warrener/wrn.sock"

// Dial connects to the daemon socket.
func Dial(ctx context.Context, socket string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", socket)
}
