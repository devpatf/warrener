// Warrener Desktop: the GUI client for people on Linux and Windows. It runs as the logged-in user and
// never touches network configuration itself; the privileged `wrn daemon` does that (root on Linux,
// the Windows service "Warrener"), driven over the unix socket /run/warrener/wrn.sock or the named
// pipe \\.\pipe\warrener (docs/contracts.md §5).
package main

import (
	"context"
	"embed"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"

	"github.com/devpatf/warrener/desktop/internal/app"
	"github.com/devpatf/warrener/desktop/internal/ipc"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

//go:embed all:frontend/dist
var assets embed.FS

//go:embed assets/warrener-256.png
var appIcon []byte

//go:embed assets/tray-connected.png
var trayConnected []byte

//go:embed assets/tray-idle.png
var trayIdle []byte

//go:embed assets/tray-alert.png
var trayAlert []byte

// macOS menu bar icons are templates (black + alpha); the system tints them for light and dark bars.
//
//go:embed assets/tray-template-connected.png
var trayTemplateConnected []byte

//go:embed assets/tray-template-idle.png
var trayTemplateIdle []byte

//go:embed assets/tray-template-alert.png
var trayTemplateAlert []byte

const appID = "dev.farnkopf.Warrener"

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: logLevel()}))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	notifier := notifications.New()
	plat := &platform{notifier: notifier, log: log}
	var quit func()
	core := app.New(app.Options{Client: ipc.New(""), Platform: plat, Version: version, Logger: log,
		Updates: true, Quit: func() {
			if quit != nil {
				quit()
			}
		}})
	bridge := app.NewBridge(ctx, core)

	var window *application.WebviewWindow
	showWindow := func() {
		if window != nil {
			window.Show()
			window.Focus()
		}
	}

	wapp := application.New(application.Options{
		Name:        "Warrener",
		Description: "Connect to your Warrener networks",
		Icon:        appIcon,
		Services: []application.Service{
			application.NewService(notifier),
			application.NewService(bridge),
		},
		Assets: application.AssetOptions{Handler: application.AssetFileServerFS(assets)},
		Linux: application.LinuxOptions{
			ApplicationID:                 appID,
			DisableQuitOnLastWindowClosed: true, // keep running in the tray
		},
		// macOS: a menu bar app (no Dock icon); the window opens from the menu bar icon.
		Mac: application.MacOptions{ActivationPolicy: application.ActivationPolicyAccessory},
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
			WebviewUserDataPath:           webviewDataDir(), // not the roaming %APPDATA%
		},
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID:               appID,
			OnSecondInstanceLaunch: func(application.SecondInstanceData) { application.InvokeAsync(showWindow) },
		},
	})
	plat.app = wapp
	quit = wapp.Quit

	startHidden := false
	for _, a := range os.Args[1:] {
		if a == "--hidden" || a == "--tray" {
			startHidden = true
		}
	}

	window = wapp.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:             "main",
		Title:            "Warrener",
		Width:            380,
		Height:           620,
		MinWidth:         360,
		MinHeight:        520,
		MaxWidth:         480,
		Hidden:           startHidden,
		InitialPosition:  application.WindowCentered,
		BackgroundColour: application.NewRGB(14, 17, 20),
		URL:              "/",
		Linux:            application.LinuxWindow{Icon: appIcon},
	})
	// Closing the window hides it; the app lives on in the tray. Quit via the tray menu.
	window.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		window.Hide()
		e.Cancel()
	})
	window.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) { go core.Refresh(ctx) })

	// Start watching the daemon only once GTK runs: emitting events or touching the tray before
	// the main loop is up can stall startup (seen under Xvfb).
	wapp.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		plat.started.Store(true)
		newTray(wapp, core, ctx, showWindow)
		go core.Run(ctx)
	})

	if err := wapp.Run(); err != nil {
		log.Error("application failed", "err", err)
		os.Exit(1)
	}
}

// webviewDataDir is where WebView2 keeps its profile on Windows (%LOCALAPPDATA%\Warrener\WebView2).
func webviewDataDir() string {
	if runtime.GOOS != "windows" {
		return ""
	}
	dir, err := os.UserCacheDir() // %LOCALAPPDATA% on Windows
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "Warrener", "WebView2")
}

func logLevel() slog.Level {
	if strings.EqualFold(os.Getenv("WARRENER_DEBUG"), "1") {
		return slog.LevelDebug
	}
	return slog.LevelInfo
}

// platform adapts Wails to app.Platform.
type platform struct {
	started  atomic.Bool
	app      *application.App
	notifier *notifications.NotificationService
	log      *slog.Logger
}

func (p *platform) Emit(event string, data any) {
	if p.started.Load() {
		p.app.Event.Emit(event, data)
	}
}

func (p *platform) OpenURL(u string) error { return p.app.Browser.OpenURL(u) }

func (p *platform) Notify(id, title, body string) {
	err := p.notifier.SendNotification(notifications.NotificationOptions{ID: id, Title: title, Body: body})
	if err != nil {
		p.log.Warn("notification failed", "err", err)
	}
}

func (p *platform) AutostartEnabled() (bool, error) {
	st, err := p.app.Autostart.Status()
	return st.Enabled, err
}

func (p *platform) SetAutostart(on bool) error {
	if on {
		return p.app.Autostart.EnableWithOptions(application.AutostartOptions{
			Identifier: "warrener-desktop",
			Arguments:  []string{"--hidden"},
		})
	}
	return p.app.Autostart.Disable()
}
