// Package app holds the desktop backend logic: it mirrors the daemon state, drives the OAuth login,
// persists settings and schedules the session-expiry notification. It is UI-toolkit agnostic;
// main.go wires it to Wails through the Platform interface and exposes Bridge to the frontend.
package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"sync"
	"time"

	"github.com/devpatf/warrener/desktop/internal/config"
	"github.com/devpatf/warrener/desktop/internal/ipc"
	"github.com/devpatf/warrener/desktop/internal/oauth"
	"github.com/devpatf/warrener/desktop/internal/update"
)

// What the UI says when the daemon socket refuses us.
var permissionMessage, permissionError = func() (string, string) {
	switch runtime.GOOS {
	case "windows":
		return "Windows denied access to the Warrener service. Reinstall Warrener, or sign in to Windows interactively.",
			"Windows denied access to the Warrener service"
	case "darwin":
		return "No permission to talk to the Warrener service. Your user needs to be in the group \"staff\" (every standard macOS user is).",
			"no permission to talk to the Warrener service"
	}
	return "No permission to talk to the Warrener service. Add your user to the group \"warrener\" and log in again.",
		"no permission to talk to the Warrener service (group \"warrener\")"
}()

// EventState is emitted to the frontend with a View whenever anything changes.
const EventState = "warrener:state"

// ExpiryWarning is how long before expiresAt the "sign in again" notification fires.
const ExpiryWarning = 10 * time.Minute

// Platform is what the backend needs from the GUI toolkit.
type Platform interface {
	Emit(event string, data any)
	OpenURL(url string) error
	Notify(id, title, body string)
	AutostartEnabled() (bool, error)
	SetAutostart(enabled bool) error
}

// DaemonInfo says whether the daemon socket is usable.
type DaemonInfo struct {
	Reachable bool `json:"reachable"`
	// Problem: "" | "not_running" | "permission" | "error"
	Problem string `json:"problem,omitempty"`
	Message string `json:"message,omitempty"`
	Socket  string `json:"socket"`
}

// View is the complete UI state, sent with EventState and returned by Bridge.State.
type View struct {
	Daemon  DaemonInfo    `json:"daemon"`
	Status  *ipc.Status   `json:"status,omitempty"`
	Config  config.Config `json:"config"`
	Busy    string        `json:"busy,omitempty"`  // connect | disconnect | login | logout | route-all
	Error   string        `json:"error,omitempty"` // last action error, cleared by the next action
	Version string        `json:"version"`
	// OS is runtime.GOOS ("linux", "windows"): the UI shows the matching service instructions.
	OS string `json:"os"`
	// Update is a newer Warrener Desktop the server offers (nil: up to date or unknown).
	Update *UpdateInfo `json:"update,omitempty"`
	// SessionStartedAt is when the current device session (Status.ExpiresAt) began, if known.
	SessionStartedAt *time.Time `json:"sessionStartedAt,omitempty"`
}

// Options configures a Core.
type Options struct {
	Client     *ipc.Client
	Platform   Platform
	ConfigPath string
	Version    string
	HTTPClient *http.Client
	Logger     *slog.Logger
	Now        func() time.Time
	// Updates turns on the periodic update check against the server's /downloads/manifest.json.
	Updates bool
	// Quit ends the app (after an update was handed to the installer).
	Quit func()
}

// Core is the backend state machine.
type Core struct {
	ipc      *ipc.Client
	platform Platform
	cfgPath  string
	version  string
	hc       *http.Client
	log      *slog.Logger
	now      func() time.Time

	mu             sync.Mutex
	cfg            config.Config
	status         *ipc.Status
	daemon         DaemonInfo
	busy           string
	lastErr        string
	loginCancel    context.CancelFunc
	listeners      []func(View)
	expiryTimer    *time.Timer
	warnedFor      time.Time // expiresAt we already warned about
	updates        bool
	quit           func()
	update         *UpdateInfo
	updateFile     *update.File
	updateNotified string    // version already announced
	endedFor       time.Time // expiresAt we already announced as ended
}

// New creates a Core and loads the config (a broken config file is logged and replaced).
func New(o Options) *Core {
	if o.Client == nil {
		o.Client = ipc.New("")
	}
	if o.ConfigPath == "" {
		o.ConfigPath = config.DefaultPath()
	}
	if o.HTTPClient == nil {
		o.HTTPClient = &http.Client{Timeout: 20 * time.Second}
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	c := &Core{ipc: o.Client, platform: o.Platform, cfgPath: o.ConfigPath, version: o.Version,
		hc: o.HTTPClient, log: o.Logger, now: o.Now, updates: o.Updates, quit: o.Quit}
	cfg, err := config.Load(o.ConfigPath)
	if err != nil {
		c.log.Warn("ignoring unreadable config", "err", err)
	}
	c.cfg = cfg
	c.daemon = DaemonInfo{Socket: o.Client.Socket()}
	return c
}

// OnChange registers fn to be called (outside the lock) with every new View.
func (c *Core) OnChange(fn func(View)) {
	c.mu.Lock()
	c.listeners = append(c.listeners, fn)
	c.mu.Unlock()
}

// View returns the current state.
func (c *Core) View() View {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.viewLocked()
}

func (c *Core) viewLocked() View {
	v := View{Daemon: c.daemon, Config: c.cfg, Busy: c.busy, Error: c.lastErr, Version: c.version, OS: runtime.GOOS}
	if c.update != nil {
		u := *c.update
		v.Update = &u
	}
	if c.status != nil {
		st := *c.status
		v.Status = &st
	}
	v.Config.Session = nil
	if s := c.cfg.Session; s != nil && c.status != nil && c.status.ExpiresAt != nil && s.ExpiresAt.Equal(*c.status.ExpiresAt) {
		t := s.StartedAt
		v.SessionStartedAt = &t
	}
	return v
}

// changed publishes the current view. Call without holding mu.
func (c *Core) changed() {
	c.mu.Lock()
	v := c.viewLocked()
	ls := append([]func(View){}, c.listeners...)
	c.mu.Unlock()
	if c.platform != nil {
		c.platform.Emit(EventState, v)
	}
	for _, fn := range ls {
		fn(v)
	}
}

// Run keeps a /v1/watch stream open (reconnecting with backoff) until ctx ends.
func (c *Core) Run(ctx context.Context) {
	if c.updates {
		go c.runUpdates(ctx)
	}
	backoff := time.Second
	for ctx.Err() == nil {
		// Prime with a plain status call so an unreachable daemon is reported immediately.
		st, err := c.ipc.Status(ctx)
		if err == nil {
			c.setStatus(st)
			backoff = time.Second
			err = c.ipc.Watch(ctx, func(s ipc.Status) { c.setStatus(&s) })
		}
		if ctx.Err() != nil {
			return
		}
		c.setDaemonError(err)
		sleep := backoff + time.Duration(rand.Int64N(int64(backoff/2)+1))
		select {
		case <-ctx.Done():
			return
		case <-time.After(sleep):
		}
		backoff = min(backoff*2, 15*time.Second)
	}
}

// Refresh re-reads the status once (used after actions and when the window is shown).
func (c *Core) Refresh(ctx context.Context) {
	st, err := c.ipc.Status(ctx)
	if err != nil {
		c.setDaemonError(err)
		return
	}
	c.setStatus(st)
}

func (c *Core) setDaemonError(err error) {
	if err == nil {
		return
	}
	reason := ipc.UnavailableReason(err)
	info := DaemonInfo{Socket: c.ipc.Socket()}
	switch reason {
	case "permission":
		info.Problem, info.Message = "permission", permissionMessage
	case "not_running":
		info.Problem, info.Message = "not_running", "The Warrener service (wrn daemon) is not running."
	default:
		// The stream broke but the daemon answered before; stay "reachable" with the last status.
		var ae *ipc.APIError
		if errors.As(err, &ae) {
			info.Reachable = true
		} else if errors.Is(err, context.Canceled) {
			return
		} else {
			info.Problem, info.Message = "error", err.Error()
		}
	}
	c.mu.Lock()
	same := c.daemon == info
	c.daemon = info
	if !info.Reachable {
		c.status = nil
	}
	c.mu.Unlock()
	if !same || !info.Reachable {
		c.changed()
	}
	c.log.Debug("daemon unavailable", "err", err)
}

func (c *Core) setStatus(st *ipc.Status) {
	c.mu.Lock()
	c.daemon = DaemonInfo{Reachable: true, Socket: c.ipc.Socket()}
	prev := c.status
	c.status = st
	if st.ExpiresAt != nil && (c.cfg.Session == nil || !c.cfg.Session.ExpiresAt.Equal(*st.ExpiresAt)) {
		start := c.now()
		// A session renewed while we were not watching: we only know it started no later than now.
		c.cfg.Session = &config.Session{StartedAt: start, ExpiresAt: *st.ExpiresAt}
		c.saveLocked()
	}
	if st.ServerURL != "" && c.cfg.ServerURL == "" {
		c.cfg.ServerURL = st.ServerURL
		c.saveLocked()
	}
	c.scheduleExpiryLocked()
	c.mu.Unlock()

	if prev != nil && prev.State != ipc.StateExpired && st.State == ipc.StateExpired {
		c.announceEnded(st)
	}
	c.changed()
}

func (c *Core) announceEnded(st *ipc.Status) {
	c.mu.Lock()
	var key time.Time
	if st.ExpiresAt != nil {
		key = *st.ExpiresAt
	}
	if !c.endedFor.IsZero() && c.endedFor.Equal(key) {
		c.mu.Unlock()
		return
	}
	c.endedFor = key
	c.mu.Unlock()
	if c.platform == nil {
		return
	}
	if st.AutoRenew {
		// The daemon keeps trying to renew (typically the server was unreachable for a while).
		c.platform.Notify("warrener-session-ended", "Warrener session ended",
			"Warrener reconnects automatically as soon as the server is reachable.")
		return
	}
	c.platform.Notify("warrener-session-ended", "Warrener session ended", "Sign in again to reconnect.")
}

// scheduleExpiryLocked (re)arms the timer for the "expires soon" notification.
func (c *Core) scheduleExpiryLocked() {
	if c.expiryTimer != nil {
		c.expiryTimer.Stop()
		c.expiryTimer = nil
	}
	st := c.status
	// With auto-renewal the daemon extends the session long before it ends; no reminder needed.
	if st == nil || st.ExpiresAt == nil || st.State != ipc.StateConnected || st.AutoRenew {
		return
	}
	exp := *st.ExpiresAt
	if c.warnedFor.Equal(exp) {
		return
	}
	left := exp.Sub(c.now())
	if left <= 0 {
		return
	}
	fire := func() {
		c.mu.Lock()
		if c.warnedFor.Equal(exp) {
			c.mu.Unlock()
			return
		}
		c.warnedFor = exp
		c.mu.Unlock()
		if c.platform != nil {
			mins := int(time.Until(exp).Round(time.Minute) / time.Minute)
			c.platform.Notify("warrener-session-expiring", "Warrener session expires soon",
				fmt.Sprintf("Your session ends in %d min. Sign in again to stay connected.", max(mins, 1)))
		}
	}
	if left <= ExpiryWarning {
		go fire()
		return
	}
	c.expiryTimer = time.AfterFunc(left-ExpiryWarning, fire)
}

func (c *Core) saveLocked() {
	if err := config.Save(c.cfgPath, c.cfg); err != nil {
		c.log.Warn("saving config failed", "path", c.cfgPath, "err", err)
	}
}

// begin marks an action as running; it fails if another one is in flight.
func (c *Core) begin(action string) error {
	c.mu.Lock()
	if c.busy != "" {
		b := c.busy
		c.mu.Unlock()
		return fmt.Errorf("please wait, %s is in progress", b)
	}
	c.busy, c.lastErr = action, ""
	c.mu.Unlock()
	c.changed()
	return nil
}

func (c *Core) end(err error) error {
	c.mu.Lock()
	c.busy = ""
	if err != nil && !errors.Is(err, oauth.ErrCancelled) {
		c.lastErr = err.Error()
	}
	c.mu.Unlock()
	c.changed()
	if errors.Is(err, oauth.ErrCancelled) {
		return nil
	}
	return err
}

// Connect brings the tunnel up in networkID ("" = configured/default), signing in first if needed.
func (c *Core) Connect(ctx context.Context, networkID string) error {
	if err := c.begin("connect"); err != nil {
		return err
	}
	return c.end(c.connect(ctx, networkID))
}

func (c *Core) connect(ctx context.Context, networkID string) error {
	c.mu.Lock()
	if networkID != "" && networkID != c.cfg.NetworkID {
		c.cfg.NetworkID = networkID
		c.saveLocked()
	}
	networkID = c.cfg.NetworkID
	// An expired session is tried with Up first: the daemon renews it with the stored login and
	// only answers SESSION_EXPIRED when a new sign-in is really needed.
	needLogin := c.status != nil && (c.status.State == ipc.StateUnconfigured ||
		(c.status.State == ipc.StateExpired && !c.status.AutoRenew))
	c.mu.Unlock()

	if !needLogin {
		err := c.ipc.Up(ctx, networkID)
		if err == nil {
			c.Refresh(ctx)
			return nil
		}
		if !ipc.NeedsLogin(err) {
			return humanize(err)
		}
	}
	return c.login(ctx, networkID)
}

// Login runs the browser login and hands the session to the daemon, then connects.
func (c *Core) Login(ctx context.Context) error {
	if err := c.begin("login"); err != nil {
		return err
	}
	c.mu.Lock()
	nid := c.cfg.NetworkID
	c.mu.Unlock()
	return c.end(c.login(ctx, nid))
}

func (c *Core) login(ctx context.Context, networkID string) error {
	c.mu.Lock()
	server := c.cfg.ServerURL
	c.busy = "login"
	lctx, cancel := context.WithCancel(ctx)
	c.loginCancel = cancel
	c.mu.Unlock()
	c.changed()
	defer func() {
		cancel()
		c.mu.Lock()
		c.loginCancel = nil
		c.mu.Unlock()
	}()
	if server == "" {
		return errors.New("set your Warrener server address in Settings first")
	}

	tok, err := oauth.Login(lctx, oauth.LoginOptions{ServerURL: server, HTTPClient: c.hc, OpenBrowser: c.openURL})
	if err != nil {
		return err
	}
	if err := c.ipc.DeviceSession(ctx, ipc.DeviceSessionRequest{ServerURL: server, AccessToken: tok.AccessToken,
		RefreshToken: tok.RefreshToken, NetworkID: networkID}); err != nil {
		return humanize(err)
	}
	c.mu.Lock()
	c.cfg.Session = nil // the next status with expiresAt starts a fresh ring
	c.busy = "connect"
	c.mu.Unlock()
	c.changed()
	if err := c.ipc.Up(ctx, networkID); err != nil {
		return humanize(err)
	}
	c.Refresh(ctx)
	return nil
}

func (c *Core) openURL(u string) error {
	if c.platform == nil {
		return errors.New("no browser available")
	}
	return c.platform.OpenURL(u)
}

// CancelLogin aborts a running browser login.
func (c *Core) CancelLogin() {
	c.mu.Lock()
	cancel := c.loginCancel
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// Disconnect brings the tunnel down, keeping the session.
func (c *Core) Disconnect(ctx context.Context) error {
	if err := c.begin("disconnect"); err != nil {
		return err
	}
	err := c.ipc.Down(ctx)
	if err == nil {
		c.Refresh(ctx)
	}
	return c.end(humanize(err))
}

// SetRouteAll stores the choice to route all traffic through Warrener at the daemon. It only takes
// effect while the network map allows internet access (Status.RouteAllAllowed); turning it off
// always works.
func (c *Core) SetRouteAll(ctx context.Context, enabled bool) error {
	if err := c.begin("route-all"); err != nil {
		return err
	}
	return c.end(humanize(c.routeAll(ctx, ipc.RouteAllRequest{Enabled: enabled})))
}

// SetExitProfile chooses the way out while routing all traffic: an exit profile the network map
// offers (Status.ExitProfiles), or "" for the gateway's own uplink. The route-all switch keeps its
// position; the daemon keeps the choice and tells the server, and the profile becomes active once
// the gateway steers this device (Status.RouteAllActive).
func (c *Core) SetExitProfile(ctx context.Context, id string) error {
	if err := c.begin("route-all"); err != nil {
		return err
	}
	c.mu.Lock()
	enabled := c.status != nil && c.status.RouteAll
	c.mu.Unlock()
	err := c.routeAll(ctx, ipc.RouteAllRequest{Enabled: enabled, ExitProfile: &id})
	return c.end(humanize(err))
}

func (c *Core) routeAll(ctx context.Context, req ipc.RouteAllRequest) error {
	st, err := c.ipc.SetRouteAll(ctx, req)
	switch {
	case err != nil:
		var ae *ipc.APIError
		if errors.As(err, &ae) && (ae.StatusCode == http.StatusNotFound || ae.StatusCode == http.StatusMethodNotAllowed) {
			err = errors.New("this Warrener service cannot route all traffic yet; update Warrener on this computer")
		}
		return err
	case st != nil:
		c.setStatus(st)
		// A daemon from before exit profiles ignores the field and keeps routing through the gateway.
		if req.ExitProfile != nil && st.ExitProfile != *req.ExitProfile {
			return errors.New("this Warrener service cannot choose a way out yet; update Warrener on this computer")
		}
	default:
		c.Refresh(ctx)
	}
	return nil
}

// Logout ends the device session at the daemon (and thereby at the server).
func (c *Core) Logout(ctx context.Context) error {
	if err := c.begin("logout"); err != nil {
		return err
	}
	err := c.ipc.Logout(ctx)
	if err == nil {
		c.mu.Lock()
		c.cfg.Session = nil
		c.saveLocked()
		c.mu.Unlock()
		c.Refresh(ctx)
	}
	return c.end(humanize(err))
}

// Networks lists joinable networks (requires a session at the daemon).
func (c *Core) Networks(ctx context.Context) ([]ipc.Network, error) {
	n, err := c.ipc.Networks(ctx)
	return n, humanize(err)
}

// Resources lists reachable resources.
func (c *Core) Resources(ctx context.Context) ([]ipc.Resource, error) {
	r, err := c.ipc.Resources(ctx)
	return r, humanize(err)
}

// SelectNetwork stores the chosen network; when connected elsewhere it switches over.
func (c *Core) SelectNetwork(ctx context.Context, id string) error {
	c.mu.Lock()
	c.cfg.NetworkID = id
	c.saveLocked()
	st := c.status
	c.mu.Unlock()
	c.changed()
	if st != nil && (st.State == ipc.StateConnected || st.State == ipc.StateConnecting) &&
		(st.Network == nil || st.Network.ID != id) {
		return c.Connect(ctx, id)
	}
	return nil
}

// SetServerURL validates (reachability + OAuth metadata) and stores the server address.
func (c *Core) SetServerURL(ctx context.Context, raw string) (string, error) {
	u, err := config.NormalizeServerURL(raw)
	if err != nil {
		return "", err
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if _, err := oauth.Discover(cctx, c.hc, u); err != nil {
		return "", err
	}
	c.mu.Lock()
	if c.cfg.ServerURL != u {
		c.cfg.NetworkID = "" // networks belong to a server
	}
	c.cfg.ServerURL = u
	c.saveLocked()
	c.mu.Unlock()
	c.changed()
	if c.updates {
		go func() { _ = c.CheckUpdate(context.WithoutCancel(ctx)) }()
	}
	return u, nil
}

// SetTheme stores the theme preference.
func (c *Core) SetTheme(theme string) error {
	if !config.ValidTheme(theme) {
		return fmt.Errorf("unknown theme %q", theme)
	}
	c.mu.Lock()
	c.cfg.Theme = theme
	c.saveLocked()
	c.mu.Unlock()
	c.changed()
	return nil
}

// ClearError dismisses the last action error.
func (c *Core) ClearError() {
	c.mu.Lock()
	c.lastErr = ""
	c.mu.Unlock()
	c.changed()
}

// OpenDashboard opens the server's web dashboard.
func (c *Core) OpenDashboard() error {
	c.mu.Lock()
	u := c.cfg.ServerURL
	c.mu.Unlock()
	if u == "" {
		return errors.New("no server configured")
	}
	return c.openURL(u + "/")
}

// Autostart reports whether the app starts at login.
func (c *Core) Autostart() (bool, error) {
	if c.platform == nil {
		return false, nil
	}
	return c.platform.AutostartEnabled()
}

// SetAutostart toggles start at login.
func (c *Core) SetAutostart(on bool) error {
	if c.platform == nil {
		return errors.New("autostart is not available")
	}
	return c.platform.SetAutostart(on)
}

// humanize turns transport errors into something a person can act on.
func humanize(err error) error {
	if err == nil {
		return nil
	}
	switch ipc.UnavailableReason(err) {
	case "not_running":
		return errors.New("the Warrener service is not running")
	case "permission":
		return errors.New(permissionError)
	}
	var ae *ipc.APIError
	if errors.As(err, &ae) && ae.Message != "" {
		return errors.New(ae.Message)
	}
	return err
}
