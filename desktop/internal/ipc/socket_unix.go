//go:build !windows && !darwin

package ipc

// DefaultSocket is the daemon socket path. WARRENER_SOCKET overrides it.
const DefaultSocket = "/run/warrener/wrn.sock"
