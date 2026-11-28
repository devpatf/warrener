//go:build !windows

package daemon

import (
	"fmt"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

const adminHint = "root (run with sudo)"

// listenIPC creates the unix socket: mode 0660, group SocketGroup.
func (d *Daemon) listenIPC() (net.Listener, error) {
	path := d.opt.Socket
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	if fi, err := os.Lstat(path); err == nil && fi.Mode()&os.ModeSocket != 0 {
		// Stale socket from a previous run (we hold no lock; refuse if alive).
		if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
			c.Close()
			return nil, fmt.Errorf("another daemon is listening on %s", path)
		}
		_ = os.Remove(path)
	}
	old := unix.Umask(0o117)
	ln, err := net.Listen("unix", path)
	unix.Umask(old)
	if err != nil {
		return nil, fmt.Errorf("listen %s: %w", path, err)
	}
	gid := -1
	if g, err := user.LookupGroup(d.opt.SocketGroup); err == nil {
		gid, _ = strconv.Atoi(g.Gid)
	} else {
		d.log.Warn("socket group missing; only root can use the daemon socket", "group", d.opt.SocketGroup)
	}
	if gid >= 0 {
		if err := os.Chown(path, 0, gid); err != nil {
			d.log.Warn("chown socket", "err", err)
		}
	}
	if err := os.Chmod(path, 0o660); err != nil {
		d.log.Warn("chmod socket", "err", err)
	}
	return ln, nil
}
