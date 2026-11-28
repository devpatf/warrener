//go:build !windows

package ipc

import (
	"context"
	"net"
)

func dialDaemon(ctx context.Context, socket string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", socket)
}
