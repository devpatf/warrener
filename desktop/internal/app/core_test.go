package app

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devpatf/warrener/desktop/internal/config"
	"github.com/devpatf/warrener/desktop/internal/ipc"
)

type fakePlatform struct {
	mu       sync.Mutex
	notified []string
	emitted  int
}

func (p *fakePlatform) Emit(string, any) { p.mu.Lock(); p.emitted++; p.mu.Unlock() }
func (p *fakePlatform) OpenURL(u string) error {
	// act as the browser: follow the authorize redirect back to the loopback callback
	go func() {
		if res, err := http.Get(u); err == nil {
			res.Body.Close()
		}
	}()
	return nil
}
func (p *fakePlatform) Notify(id, _, _ string) {
	p.mu.Lock()
	p.notified = append(p.notified, id)
	p.mu.Unlock()
}
func (p *fakePlatform) AutostartEnabled() (bool, error) { return false, nil }
func (p *fakePlatform) SetAutostart(bool) error         { return nil }
func (p *fakePlatform) notes() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string{}, p.notified...)
}

// daemon is a fake wrn daemon: /v1/up needs a session first.
type daemon struct {
	mu      sync.Mutex
	session *ipc.DeviceSessionRequest
	state   ipc.State
	exp     *time.Time
	auto    bool // report autoRenew
	ups     []string
	// route-all: allowed by the map; forbid answers 403 FORBIDDEN (machine mode, not root)
	routeAll, routeAllAllowed, forbid bool
	// exit profiles: the choice, the offered ones; oldDaemon ignores exitProfile in the request
	exitProfile string
	profiles    []ipc.ExitProfile
	oldDaemon   bool
}

func (d *daemon) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		json.NewEncoder(w).Encode(d.statusLocked())
	})
	mux.HandleFunc("POST /v1/route-all", func(w http.ResponseWriter, r *http.Request) {
		var b ipc.RouteAllRequest
		json.NewDecoder(r.Body).Decode(&b)
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.forbid {
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, `{"statusCode":403,"error":"Forbidden","message":"only root may change routing on this machine","code":"FORBIDDEN"}`)
			return
		}
		d.routeAll = b.Enabled
		if b.ExitProfile != nil && !d.oldDaemon {
			d.exitProfile = *b.ExitProfile
		}
		json.NewEncoder(w).Encode(d.statusLocked())
	})
	mux.HandleFunc("POST /v1/device/session", func(w http.ResponseWriter, r *http.Request) {
		var s ipc.DeviceSessionRequest
		json.NewDecoder(r.Body).Decode(&s)
		d.mu.Lock()
		d.session = &s
		d.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /v1/up", func(w http.ResponseWriter, r *http.Request) {
		var b struct{ NetworkID string }
		json.NewDecoder(r.Body).Decode(&b)
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.session == nil {
			w.WriteHeader(http.StatusUnauthorized)
			io.WriteString(w, `{"statusCode":401,"message":"not logged in","code":"NEEDS_LOGIN"}`)
			return
		}
		d.ups = append(d.ups, b.NetworkID)
		d.state = ipc.StateConnected
		exp := time.Now().Add(8 * time.Hour).UTC().Truncate(time.Second)
		d.exp = &exp
		w.WriteHeader(http.StatusNoContent)
	})
	return mux
}

func (d *daemon) statusLocked() ipc.Status {
	st := ipc.Status{State: d.state, Mode: "device", ExpiresAt: d.exp, AutoRenew: d.auto, RouteAll: d.routeAll,
		ExitProfile: d.exitProfile, ExitProfiles: d.profiles}
	st.RouteAllAllowed = d.routeAllAllowed
	st.InternetAllowed = d.routeAllAllowed // routeAllAllowed configures the gateway uplink
	if d.exitProfile != "" {
		st.RouteAllAllowed = st.OfferedProfile(d.exitProfile) != nil
	}
	st.RouteAllActive = d.routeAll && st.RouteAllAllowed && d.state == ipc.StateConnected
	return st
}

func startDaemon(t *testing.T, d *daemon) *ipc.Client {
	t.Helper()
	dir, _ := os.MkdirTemp("", "wrn-app")
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "wrn.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: d.handler()}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return ipc.New(sock)
}

func startAS(t *testing.T) *httptest.Server {
	mux := http.NewServeMux()
	mux.HandleFunc("/oauth/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		back, _ := url.Parse(q.Get("redirect_uri"))
		back.RawQuery = url.Values{"state": {q.Get("state")}, "code": {"c"}}.Encode()
		http.Redirect(w, r, back.String(), http.StatusFound)
	})
	mux.HandleFunc("/oauth/token", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"access_token":"at","token_type":"Bearer","expires_in":900,"refresh_token":"rt"}`)
	})
	srv := httptest.NewServer(mux) // no metadata → contract default endpoints
	t.Cleanup(srv.Close)
	return srv
}

func TestConnectSignsInWhenNeeded(t *testing.T) {
	d := &daemon{state: ipc.StateLoggedOut}
	as := startAS(t)
	cfgPath := filepath.Join(t.TempDir(), "desktop.json")
	config.Save(cfgPath, config.Config{ServerURL: as.URL, NetworkID: "n1"})
	p := &fakePlatform{}
	c := New(Options{Client: startDaemon(t, d), Platform: p, ConfigPath: cfgPath, Version: "test"})

	if err := c.Connect(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.session == nil || d.session.AccessToken != "at" || d.session.RefreshToken != "rt" || d.session.ServerURL != as.URL {
		t.Fatalf("session %+v", d.session)
	}
	if len(d.ups) != 1 || d.ups[0] != "n1" {
		t.Fatalf("ups %v", d.ups)
	}
	v := c.View()
	if v.Status == nil || v.Status.State != ipc.StateConnected || v.Busy != "" || v.Error != "" {
		t.Fatalf("view %+v", v)
	}
	if v.SessionStartedAt == nil {
		t.Fatal("session start not tracked")
	}
	if p.emitted == 0 {
		t.Fatal("no state events emitted")
	}
}

func TestConnectRenewsExpiredSessionWithoutBrowser(t *testing.T) {
	// The daemon holds the login and renews on /v1/up: no browser sign-in.
	past := time.Now().Add(-time.Minute)
	d := &daemon{state: ipc.StateExpired, exp: &past, auto: true, session: &ipc.DeviceSessionRequest{AccessToken: "old"}}
	cfgPath := filepath.Join(t.TempDir(), "desktop.json")
	config.Save(cfgPath, config.Config{ServerURL: "http://127.0.0.1:1", NetworkID: "n1"})
	c := New(Options{Client: startDaemon(t, d), Platform: &fakePlatform{}, ConfigPath: cfgPath})
	c.Refresh(context.Background())
	if err := c.Connect(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.session.AccessToken != "old" || len(d.ups) != 1 {
		t.Fatalf("session %+v ups %v: expected a plain up without a new login", d.session, d.ups)
	}
}

func TestNoExpiryWarningWithAutoRenew(t *testing.T) {
	p := &fakePlatform{}
	c := New(Options{Client: ipc.New(filepath.Join(t.TempDir(), "none.sock")), Platform: p,
		ConfigPath: filepath.Join(t.TempDir(), "d.json")})
	soon := time.Now().Add(5 * time.Minute)
	c.setStatus(&ipc.Status{State: ipc.StateConnected, ExpiresAt: &soon, AutoRenew: true})
	time.Sleep(50 * time.Millisecond)
	if n := p.notes(); len(n) != 0 || c.expiryTimer != nil {
		t.Fatalf("auto-renewing session must not warn: notes %v timer %v", n, c.expiryTimer != nil)
	}
}

func TestExpiryNotification(t *testing.T) {
	p := &fakePlatform{}
	c := New(Options{Client: ipc.New(filepath.Join(t.TempDir(), "none.sock")), Platform: p,
		ConfigPath: filepath.Join(t.TempDir(), "d.json")})
	soon := time.Now().Add(5 * time.Minute)
	c.setStatus(&ipc.Status{State: ipc.StateConnected, ExpiresAt: &soon})
	deadline := time.Now().Add(2 * time.Second)
	for len(p.notes()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := p.notes(); len(n) != 1 || n[0] != "warrener-session-expiring" {
		t.Fatalf("notes %v", n)
	}
	// same session again → no second warning
	c.setStatus(&ipc.Status{State: ipc.StateConnected, ExpiresAt: &soon})
	time.Sleep(50 * time.Millisecond)
	c.setStatus(&ipc.Status{State: ipc.StateExpired, ExpiresAt: &soon})
	if n := p.notes(); len(n) != 2 || n[1] != "warrener-session-ended" {
		t.Fatalf("notes %v", n)
	}
	// a session far in the future arms a timer instead of firing
	later := time.Now().Add(3 * time.Hour)
	c.setStatus(&ipc.Status{State: ipc.StateConnected, ExpiresAt: &later})
	if c.expiryTimer == nil {
		t.Fatal("timer not armed")
	}
}

func TestDaemonUnavailable(t *testing.T) {
	c := New(Options{Client: ipc.New(filepath.Join(t.TempDir(), "none.sock")), ConfigPath: filepath.Join(t.TempDir(), "d.json")})
	c.Refresh(context.Background())
	v := c.View()
	if v.Daemon.Reachable || v.Daemon.Problem != "not_running" {
		t.Fatalf("daemon %+v", v.Daemon)
	}
}

func TestSetRouteAll(t *testing.T) {
	d := &daemon{state: ipc.StateConnected, routeAllAllowed: true}
	p := &fakePlatform{}
	c := New(Options{Client: startDaemon(t, d), Platform: p, ConfigPath: filepath.Join(t.TempDir(), "d.json")})
	ctx := context.Background()
	c.Refresh(ctx)

	if err := c.SetRouteAll(ctx, true); err != nil {
		t.Fatal(err)
	}
	v := c.View()
	if v.Status == nil || !v.Status.RouteAll || !v.Status.RouteAllAllowed || !v.Status.RouteAllActive || v.Busy != "" || v.Error != "" {
		t.Fatalf("after on: %+v", v)
	}
	if err := c.SetRouteAll(ctx, false); err != nil {
		t.Fatal(err)
	}
	if v := c.View(); v.Status.RouteAll || v.Status.RouteAllActive {
		t.Fatalf("after off: %+v", v.Status)
	}

	// Machine mode without root: the daemon's message ends up as the action error.
	d.mu.Lock()
	d.forbid = true
	d.mu.Unlock()
	err := c.SetRouteAll(ctx, true)
	if err == nil || err.Error() != "only root may change routing on this machine" {
		t.Fatalf("err %v", err)
	}
	if v := c.View(); v.Error != err.Error() || v.Busy != "" || v.Status.RouteAll {
		t.Fatalf("view after forbidden: %+v", v)
	}
}

func TestSetRouteAllOldDaemon(t *testing.T) {
	// A daemon without the endpoint answers 404: say what to do instead of "404 page not found".
	dir, _ := os.MkdirTemp("", "wrn-app")
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "wrn.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.NotFoundHandler()}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	c := New(Options{Client: ipc.New(sock), ConfigPath: filepath.Join(t.TempDir(), "d.json")})
	err = c.SetRouteAll(context.Background(), true)
	if err == nil || c.View().Error == "" || err.Error() != c.View().Error {
		t.Fatalf("err %v view %q", err, c.View().Error)
	}
	if want := "update Warrener"; !strings.Contains(err.Error(), want) {
		t.Fatalf("err %q lacks %q", err, want)
	}
}

func TestSetExitProfile(t *testing.T) {
	d := &daemon{state: ipc.StateConnected, routeAllAllowed: true, routeAll: true,
		profiles: []ipc.ExitProfile{{ID: "x1", Name: "web-via-cobalt", Description: "Web through cobalt"}}}
	c := New(Options{Client: startDaemon(t, d), Platform: &fakePlatform{}, ConfigPath: filepath.Join(t.TempDir(), "d.json")})
	ctx := context.Background()
	c.Refresh(ctx)

	if err := c.SetExitProfile(ctx, "x1"); err != nil {
		t.Fatal(err)
	}
	v := c.View()
	if v.Status.ExitProfile != "x1" || !v.Status.RouteAll || !v.Status.RouteAllActive || v.Busy != "" || v.Error != "" {
		t.Fatalf("after x1: %+v", v)
	}
	// Back to the gateway's uplink: an empty id is sent, not left out.
	if err := c.SetExitProfile(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if v := c.View(); v.Status.ExitProfile != "" || !v.Status.RouteAll || !v.Status.InternetAllowed || !v.Status.RouteAllAllowed {
		t.Fatalf("after gateway: %+v", v.Status)
	}
	// Choosing the way out while route-all is off keeps it off.
	if err := c.SetRouteAll(ctx, false); err != nil {
		t.Fatal(err)
	}
	if err := c.SetExitProfile(ctx, "x1"); err != nil {
		t.Fatal(err)
	}
	if v := c.View(); v.Status.ExitProfile != "x1" || v.Status.RouteAll || v.Status.RouteAllActive {
		t.Fatalf("while off: %+v", v.Status)
	}
	// A profile the map no longer offers: kept, but not allowed.
	d.mu.Lock()
	d.profiles = nil
	d.routeAll = true
	d.mu.Unlock()
	c.Refresh(ctx)
	if v := c.View(); v.Status.RouteAllAllowed || v.Status.RouteAllActive || v.Status.OfferedProfile("x1") != nil || !v.Status.InternetAllowed {
		t.Fatalf("not offered: %+v", v.Status)
	}

	// A daemon from before exit profiles ignores the field: say so instead of pretending.
	d.mu.Lock()
	d.oldDaemon = true
	d.exitProfile = ""
	d.mu.Unlock()
	err := c.SetExitProfile(ctx, "x1")
	if err == nil || !strings.Contains(err.Error(), "update Warrener") || c.View().Error != err.Error() {
		t.Fatalf("old daemon: %v", err)
	}
}
