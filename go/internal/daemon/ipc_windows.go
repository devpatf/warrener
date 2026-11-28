//go:build windows

package daemon

import (
	"fmt"
	"net"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/ipc/namedpipe"

	"github.com/devpatf/warrener/go/pkg/ipc"
)

const adminHint = "an administrator (run it from an elevated terminal)"

// listenIPC creates the named pipe (ipc.PipeSecurity: interactive users may use it, like the socket's
// group warrener on Linux). A second daemon on the same pipe fails here: the first instance flag.
func (d *Daemon) listenIPC() (net.Listener, error) {
	sd, err := windows.SecurityDescriptorFromString(ipc.PipeSecurity)
	if err != nil {
		return nil, err
	}
	ln, err := (&namedpipe.ListenConfig{SecurityDescriptor: sd}).Listen(d.opt.Socket)
	if err != nil {
		if err == windows.ERROR_ACCESS_DENIED || err == windows.ERROR_PIPE_BUSY {
			return nil, fmt.Errorf("listen %s: another process owns this pipe (is another wrn daemon running?): %w", d.opt.Socket, err)
		}
		return nil, fmt.Errorf("listen %s: %w", d.opt.Socket, err)
	}
	return ln, nil
}

// peerCred identifies the pipe client by its process token: Admin = elevated or SYSTEM.
func peerCred(c net.Conn) PeerCred {
	hc, ok := c.(interface{ Handle() windows.Handle })
	if !ok {
		return PeerCred{}
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(hc.Handle(), &pid); err != nil {
		return PeerCred{}
	}
	cred := PeerCred{PID: int32(pid), Known: true}
	p, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return cred
	}
	defer windows.CloseHandle(p)
	var tok windows.Token
	if err := windows.OpenProcessToken(p, windows.TOKEN_QUERY, &tok); err != nil {
		return cred
	}
	defer tok.Close()
	cred.Admin = tok.IsElevated()
	if u, err := tok.GetTokenUser(); err == nil && u.User.Sid.IsWellKnown(windows.WinLocalSystemSid) {
		cred.Admin = true
	}
	return cred
}
