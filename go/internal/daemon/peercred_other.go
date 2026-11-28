//go:build !linux && !windows

package daemon

import "net"

// peerCred is unknown here: only Linux has SO_PEERCRED, so root-only operations are refused.
func peerCred(net.Conn) PeerCred { return PeerCred{} }
