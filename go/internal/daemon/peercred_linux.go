package daemon

import (
	"net"

	"golang.org/x/sys/unix"
)

func peerCred(c net.Conn) PeerCred {
	uc, ok := c.(*net.UnixConn)
	if !ok {
		return PeerCred{}
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return PeerCred{}
	}
	var cred *unix.Ucred
	var cerr error
	if err := raw.Control(func(fd uintptr) {
		cred, cerr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil || cerr != nil || cred == nil {
		return PeerCred{}
	}
	return PeerCred{UID: cred.Uid, GID: cred.Gid, PID: cred.Pid, Known: true, Admin: cred.Uid == 0}
}
