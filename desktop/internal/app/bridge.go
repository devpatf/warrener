package app

import (
	"context"

	"github.com/devpatf/warrener/desktop/internal/ipc"
)

// Bridge is the Wails-bound service: every exported method is callable from the frontend as
// "github.com/devpatf/warrener/desktop/internal/app.Bridge.<Method>" (see frontend/src/bridge/wails.ts).
// Keep it thin; logic lives in Core.
type Bridge struct {
	core *Core
	ctx  context.Context
}

// NewBridge returns the frontend-facing facade for core. ctx bounds all calls (app lifetime).
func NewBridge(ctx context.Context, core *Core) *Bridge { return &Bridge{core: core, ctx: ctx} }

// ServiceName names the service for Wails.
func (b *Bridge) ServiceName() string { return "Warrener" }

// State returns the full UI state (also pushed as event "warrener:state").
func (b *Bridge) State() View { return b.core.View() }

// Connect brings the tunnel up (signs in through the browser first when needed).
func (b *Bridge) Connect(networkID string) error { return b.core.Connect(b.ctx, networkID) }

// Disconnect brings the tunnel down.
func (b *Bridge) Disconnect() error { return b.core.Disconnect(b.ctx) }

// Login starts the browser sign-in.
func (b *Bridge) Login() error { return b.core.Login(b.ctx) }

// CancelLogin aborts a pending browser sign-in.
func (b *Bridge) CancelLogin() { b.core.CancelLogin() }

// SetRouteAll turns routing all traffic through Warrener on or off.
func (b *Bridge) SetRouteAll(enabled bool) error { return b.core.SetRouteAll(b.ctx, enabled) }

// SetExitProfile chooses the way out while routing all traffic ("" = the gateway's uplink).
func (b *Bridge) SetExitProfile(id string) error { return b.core.SetExitProfile(b.ctx, id) }

// Logout ends the device session.
func (b *Bridge) Logout() error { return b.core.Logout(b.ctx) }

// Networks lists joinable networks.
func (b *Bridge) Networks() ([]ipc.Network, error) { return b.core.Networks(b.ctx) }

// Resources lists reachable resources.
func (b *Bridge) Resources() ([]ipc.Resource, error) { return b.core.Resources(b.ctx) }

// SelectNetwork chooses the network to join (switches when connected).
func (b *Bridge) SelectNetwork(id string) error { return b.core.SelectNetwork(b.ctx, id) }

// SetServerURL validates and stores the server address; returns the normalized URL.
func (b *Bridge) SetServerURL(url string) (string, error) { return b.core.SetServerURL(b.ctx, url) }

// SetTheme stores "system", "light" or "dark".
func (b *Bridge) SetTheme(theme string) error { return b.core.SetTheme(theme) }

// ClearError dismisses the last error banner.
func (b *Bridge) ClearError() { b.core.ClearError() }

// OpenDashboard opens the web dashboard in the browser.
func (b *Bridge) OpenDashboard() error { return b.core.OpenDashboard() }

// Autostart reports whether the app starts at login.
func (b *Bridge) Autostart() (bool, error) { return b.core.Autostart() }

// CheckUpdate asks the server for a newer version now.
func (b *Bridge) CheckUpdate() error { return b.core.CheckUpdate(b.ctx) }

// InstallUpdate downloads and installs the offered update (the app restarts).
func (b *Bridge) InstallUpdate() error { return b.core.InstallUpdate(b.ctx) }

// SetAutostart toggles start at login.
func (b *Bridge) SetAutostart(enabled bool) error { return b.core.SetAutostart(enabled) }
