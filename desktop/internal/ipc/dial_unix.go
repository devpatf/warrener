//go:build !windows

package ipc

import (
	"context"
	"net"
)

// DefaultSocket is the daemon socket path. WARRENER_SOCKET overrides it.
const DefaultSocket = "/run/warrener/wrn.sock"

func dialDaemon(ctx context.Context, socket string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", socket)
}
