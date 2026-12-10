package main

import (
	"bytes"
	"context"
	"fmt"
	"runtime"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"github.com/devpatf/warrener/desktop/internal/app"
	"github.com/devpatf/warrener/desktop/internal/ipc"
)

// tray owns the system tray icon and menu: status, connect/disconnect, network switch,
// open window, open dashboard, quit. It is rebuilt (cheaply) on every state change.
type tray struct {
	wapp *application.App
	core *app.Core
	ctx  context.Context
	show func()
	st   *application.SystemTray

	mu        sync.Mutex
	networks  []ipc.Network
	fetchedAt time.Time
	lastKey   string
}

func newTray(wapp *application.App, core *app.Core, ctx context.Context, show func()) *tray {
	t := &tray{wapp: wapp, core: core, ctx: ctx, show: show}
	t.st = wapp.SystemTray.New()
	t.setIcon(trayIdle)
	t.st.SetTooltip("Warrener")
	t.st.OnClick(show)
	t.render(core.View())
	core.OnChange(func(v app.View) {
		t.maybeFetchNetworks(v)
		application.InvokeAsync(func() { t.render(v) })
	})
	return t
}

// maybeFetchNetworks refreshes the network list at most once a minute while a session exists.
func (t *tray) maybeFetchNetworks(v app.View) {
	if v.Status == nil || v.Status.State == ipc.StateLoggedOut || v.Status.State == ipc.StateUnconfigured {
		return
	}
	t.mu.Lock()
	if time.Since(t.fetchedAt) < time.Minute {
		t.mu.Unlock()
		return
	}
	t.fetchedAt = time.Now()
	t.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(t.ctx, 10*time.Second)
		defer cancel()
		n, err := t.core.Networks(ctx)
		if err != nil {
			return
		}
		t.mu.Lock()
		t.networks = n
		t.lastKey = "" // force re-render
		t.mu.Unlock()
		v := t.core.View()
		application.InvokeAsync(func() { t.render(v) })
	}()
}

// setIcon shows icon, or on macOS its template counterpart.
func (t *tray) setIcon(icon []byte) {
	if runtime.GOOS != "darwin" {
		t.st.SetIcon(icon)
		return
	}
	switch {
	case bytes.Equal(icon, trayConnected):
		t.st.SetTemplateIcon(trayTemplateConnected)
	case bytes.Equal(icon, trayAlert):
		t.st.SetTemplateIcon(trayTemplateAlert)
	default:
		t.st.SetTemplateIcon(trayTemplateIdle)
	}
}

func statusLabel(v app.View) (label string, icon []byte) {
	if !v.Daemon.Reachable {
		return "Service not available", trayAlert
	}
	if v.Busy == "login" {
		return "Waiting for sign-in…", trayIdle
	}
	if v.Status == nil {
		return "Starting…", trayIdle
	}
	net := ""
	if v.Status.Network != nil {
		net = " · " + v.Status.Network.Name
	}
	switch v.Status.State {
	case ipc.StateConnected:
		if v.Status.RouteAllActive {
			net += " · all traffic"
			if p := v.Status.OfferedProfile(v.Status.ExitProfile); p != nil {
				net += ": " + p.Name
			}
		}
		return "Connected" + net, trayConnected
	case ipc.StateConnecting:
		return "Connecting…" + net, trayIdle
	case ipc.StateExpired:
		if v.Status.AutoRenew {
			return "Session expired, renewing…", trayAlert
		}
		return "Session expired, sign in again", trayAlert
	case ipc.StateError:
		return "Error: " + v.Status.Error, trayAlert
	case ipc.StateUnconfigured:
		return "Not set up", trayIdle
	case ipc.StateLoggedOut:
		return "Signed out", trayIdle
	default:
		return "Disconnected", trayIdle
	}
}

func (t *tray) render(v app.View) {
	label, icon := statusLabel(v)
	state := ipc.State("")
	if v.Status != nil {
		state = v.Status.State
	}
	t.mu.Lock()
	networks := append([]ipc.Network{}, t.networks...)
	key := label + "|" + string(state) + "|" + v.Busy + "|" + v.Config.NetworkID
	if v.Status != nil {
		key += fmt.Sprintf("|route:%t%t%s|exit:%s", v.Status.RouteAll, v.Status.RouteAllAllowed, v.Status.Mode, v.Status.ExitProfile)
		for _, p := range v.Status.ExitProfiles {
			key += "," + p.ID + "=" + p.Name
		}
	}
	if v.Update != nil {
		key += "|update:" + v.Update.Version + fmt.Sprint(v.Update.Installing)
	}
	for _, n := range networks {
		key += "|" + n.ID
	}
	if key == t.lastKey {
		t.mu.Unlock()
		return
	}
	t.lastKey = key
	t.mu.Unlock()

	t.setIcon(icon)
	t.st.SetTooltip("Warrener: " + label)

	m := t.wapp.NewMenu()
	m.Add(label).SetEnabled(false)
	m.AddSeparator()
	busy := v.Busy != ""
	connected := state == ipc.StateConnected || state == ipc.StateConnecting
	if connected {
		m.Add("Disconnect").SetEnabled(!busy).OnClick(func(*application.Context) {
			go t.core.Disconnect(t.ctx)
		})
	} else if v.Busy == "login" {
		m.Add("Cancel sign-in").OnClick(func(*application.Context) { t.core.CancelLogin() })
	} else {
		text := "Connect"
		renewable := v.Status != nil && v.Status.AutoRenew
		if (state == ipc.StateExpired && !renewable) || state == ipc.StateUnconfigured || state == ipc.StateLoggedOut {
			text = "Sign in and connect"
		}
		m.Add(text).SetEnabled(!busy && v.Daemon.Reachable && v.Config.ServerURL != "").OnClick(func(*application.Context) {
			go t.core.Connect(t.ctx, "")
		})
	}
	if len(networks) > 1 {
		sub := m.AddSubmenu("Network")
		current := v.Config.NetworkID
		if v.Status != nil && v.Status.Network != nil && connected {
			current = v.Status.Network.ID
		}
		for _, n := range networks {
			id := n.ID
			sub.AddRadio(n.Name, id == current).OnClick(func(*application.Context) {
				go t.core.SelectNetwork(t.ctx, id)
			})
		}
	}
	if routeAllOffered(v) {
		t.addRouteAll(m, v, state == ipc.StateConnected)
	}
	m.AddSeparator()
	if u := v.Update; u != nil {
		text := "Update to Warrener " + u.Version
		if u.Installing {
			text = "Updating to Warrener " + u.Version + "…"
		}
		m.Add(text).SetEnabled(!u.Installing).OnClick(func(*application.Context) {
			go func() { _ = t.core.InstallUpdate(t.ctx) }()
		})
	}
	m.Add("Open Warrener").OnClick(func(*application.Context) { t.show() })
	m.Add("Open dashboard").SetEnabled(v.Config.ServerURL != "").OnClick(func(*application.Context) {
		_ = t.core.OpenDashboard()
	})
	m.AddSeparator()
	m.Add("Quit Warrener").OnClick(func(*application.Context) { t.wapp.Quit() })
	t.st.SetMenu(m)
}

// routeAllOffered: the choice exists for signed-in devices and machines (not gateways).
func routeAllOffered(v app.View) bool {
	st := v.Status
	return v.Daemon.Reachable && st != nil && st.Mode != "gateway" &&
		st.State != ipc.StateLoggedOut && st.State != ipc.StateUnconfigured
}

// addRouteAll adds the "Route all traffic" checkbox. Turning it on needs the network map to allow
// internet access (known while connected); turning it off always works.
func (t *tray) addRouteAll(m *application.Menu, v app.View, connected bool) {
	st := v.Status
	label := "Route all traffic through Warrener"
	allowed := st.RouteAllAllowed // the map allows the chosen way out
	if connected && !allowed {
		label += " (not allowed)"
	}
	want := !st.RouteAll
	m.AddCheckbox(label, st.RouteAll).
		SetEnabled(v.Busy == "" && (st.RouteAll || allowed)).
		OnClick(func(*application.Context) {
			go t.rerenderOnError(t.core.SetRouteAll(t.ctx, want))
		})
	opts := wayOutOptions(st)
	if len(opts) < 2 && st.ExitProfile == "" {
		return
	}
	sub := m.AddSubmenu("Way out")
	for _, o := range opts {
		id := o.id
		sub.AddRadio(o.label, id == st.ExitProfile).SetEnabled(v.Busy == "" && !o.disabled).OnClick(func(*application.Context) {
			go t.rerenderOnError(t.core.SetExitProfile(t.ctx, id))
		})
	}
}

// rerenderOnError redraws the menu after a failed change: Wails already moved the check mark.
func (t *tray) rerenderOnError(err error) {
	if err == nil {
		return
	}
	t.mu.Lock()
	t.lastKey = ""
	t.mu.Unlock()
	v := t.core.View()
	application.InvokeAsync(func() { t.render(v) })
}

type wayOut struct {
	id, label string
	disabled  bool // not allowed: listed only because it is the current choice
}

// wayOutOptions lists the ways out to the internet: the gateway's own uplink (while the map allows
// it) and the exit profiles the network map offers. A chosen way out that is not (or no longer)
// allowed stays listed, marked, so the choice remains visible.
func wayOutOptions(st *ipc.Status) []wayOut {
	var out []wayOut
	switch {
	case st.InternetAllowed:
		out = append(out, wayOut{id: "", label: "Gateway"})
	case st.ExitProfile == "":
		out = append(out, wayOut{id: "", label: "Gateway (not allowed)", disabled: true})
	}
	for _, p := range st.ExitProfiles {
		out = append(out, wayOut{id: p.ID, label: p.Name})
	}
	if st.ExitProfile != "" && st.OfferedProfile(st.ExitProfile) == nil {
		out = append(out, wayOut{id: st.ExitProfile, label: "Chosen profile (not available)", disabled: true})
	}
	return out
}
