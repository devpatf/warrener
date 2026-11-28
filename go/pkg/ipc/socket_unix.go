//go:build !windows && !darwin

package ipc

// DefaultSocket is the daemon socket path; override with $WARRENER_SOCKET.
const DefaultSocket = "/run/warrener/wrn.sock"
