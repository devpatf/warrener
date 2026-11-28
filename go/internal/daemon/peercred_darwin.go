package daemon

import (
	"net"

	"golang.org/x/sys/unix"
)

// peerCred reads LOCAL_PEERCRED (the macOS counterpart of SO_PEERCRED; no pid).
func peerCred(c net.Conn) PeerCred {
	uc, ok := c.(*net.UnixConn)
	if !ok {
		return PeerCred{}
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return PeerCred{}
	}
	var cred *unix.Xucred
	var cerr error
	if err := raw.Control(func(fd uintptr) {
		cred, cerr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	}); err != nil || cerr != nil || cred == nil {
		return PeerCred{}
	}
	pc := PeerCred{UID: cred.Uid, Known: true, Admin: cred.Uid == 0}
	if cred.Ngroups > 0 {
		pc.GID = cred.Groups[0]
	}
	return pc
}
