package app

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/devpatf/warrener/desktop/internal/update"
)

// UpdateInfo is a newer Warrener Desktop offered by the user's server (View.Update).
type UpdateInfo struct {
	Version string `json:"version"`
	Size    int64  `json:"size"`
	// CanInstall: one click (Windows installer, Linux via pkexec); otherwise the package is downloaded and opened.
	CanInstall bool   `json:"canInstall"`
	Installing bool   `json:"installing,omitempty"`
	Error      string `json:"error,omitempty"`
}

// UpdateInterval is how often the server's manifest is checked.
const UpdateInterval = 6 * time.Hour

// runUpdates checks for updates shortly after start and then periodically, until ctx ends.
func (c *Core) runUpdates(ctx context.Context) {
	select {
	case <-ctx.Done():
		return
	case <-time.After(20 * time.Second):
	}
	for {
		if err := c.CheckUpdate(ctx); err != nil && ctx.Err() == nil {
			c.log.Debug("update check", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(UpdateInterval):
		}
	}
}

// CheckUpdate asks the configured server whether it ships a newer Warrener Desktop.
func (c *Core) CheckUpdate(ctx context.Context) error {
	c.mu.Lock()
	server := c.cfg.ServerURL
	installing := c.update != nil && c.update.Installing
	c.mu.Unlock()
	if server == "" || installing {
		return nil
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	m, err := update.Fetch(cctx, c.hc, server)
	if errors.Is(err, update.ErrNoManifest) {
		c.setUpdate(nil, nil)
		return nil
	}
	if err != nil {
		return err
	}
	f := update.Pick(m, runtime.GOOS, runtime.GOARCH, update.Formats())
	if f == nil || !update.Newer(m.Version, c.version) {
		c.setUpdate(nil, nil)
		return nil
	}
	info := &UpdateInfo{Version: m.Version, Size: f.Size, CanInstall: update.CanInstall(f.Format)}
	c.setUpdate(info, f)
	c.mu.Lock()
	first := c.updateNotified != m.Version
	c.updateNotified = m.Version
	c.mu.Unlock()
	if first && c.platform != nil {
		c.platform.Notify("update", "Warrener "+m.Version+" is available", "Open Warrener to update.")
	}
	return nil
}

func (c *Core) setUpdate(u *UpdateInfo, f *update.File) {
	c.mu.Lock()
	c.update, c.updateFile = u, f
	c.mu.Unlock()
	c.changed()
}

// InstallUpdate downloads the offered package (checksum verified) and installs it: on Windows the
// installer runs elevated and restarts Warrener, on Linux pkexec installs it and Warrener restarts.
// Without a one-click path the package is opened for the user instead.
func (c *Core) InstallUpdate(ctx context.Context) error {
	c.mu.Lock()
	u, f, server := c.update, c.updateFile, c.cfg.ServerURL
	if u == nil || f == nil || u.Installing {
		c.mu.Unlock()
		return nil
	}
	u.Installing, u.Error = true, ""
	c.mu.Unlock()
	c.changed()

	err := c.installUpdate(ctx, server, u, f)
	c.mu.Lock()
	if c.update == u {
		u.Installing = false
		if err != nil {
			u.Error = err.Error()
		}
	}
	c.mu.Unlock()
	c.changed()
	return err
}

func (c *Core) installUpdate(ctx context.Context, server string, u *UpdateInfo, f *update.File) error {
	url := strings.TrimRight(server, "/") + "/downloads/" + f.Name
	if !u.CanInstall {
		return c.platform.OpenURL(url)
	}
	dctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	dir := filepath.Join(os.TempDir(), "warrener-update-"+u.Version)
	path, err := update.Download(dctx, &http.Client{}, url, f.SHA256, dir, f.Name)
	if err != nil {
		return err
	}
	if err := update.Install(ctx, path, f.Format); err != nil {
		return err
	}
	if err := update.Relaunch(); err != nil {
		c.log.Warn("restart after update", "err", err)
	}
	if c.quit != nil {
		// Windows: let the installer replace the files; Linux: the relaunch above starts the new version.
		go func() {
			time.Sleep(time.Second)
			c.quit()
		}()
	}
	return nil
}
