//go:build !windows

package ipc

import (
	"context"
	"net"
)

// Dial connects to the daemon socket.
func Dial(ctx context.Context, socket string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", socket)
}
