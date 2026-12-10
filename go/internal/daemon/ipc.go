package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/config"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/internal/version"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

type credKey struct{}

// PeerCred identifies the process on the other end of an IPC connection (SO_PEERCRED on Linux,
// the client process token on Windows).
type PeerCred struct {
	UID, GID uint32
	PID      int32
	Known    bool
	// Admin: uid 0, or on Windows an elevated administrator or SYSTEM.
	Admin bool
}

func credFrom(ctx context.Context) PeerCred {
	c, _ := ctx.Value(credKey{}).(PeerCred)
	return c
}

type ipcError struct {
	status int
	code   string
	msg    string
}

func (e *ipcError) Error() string { return e.msg }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var ie *ipcError
	if !errors.As(err, &ie) {
		ie = &ipcError{status: http.StatusBadGateway, code: ipc.CodeServerError, msg: err.Error()}
		if s := api.StatusOf(err); s != 0 {
			ie.status = s
			if c := api.CodeOf(err); c != "" {
				ie.code = c
			}
		}
	}
	writeJSON(w, ie.status, ipc.ErrorBody{StatusCode: ie.status, Error: http.StatusText(ie.status), Message: ie.msg, Code: ie.code})
}

func badRequest(msg string) error {
	return &ipcError{status: http.StatusBadRequest, code: ipc.CodeInvalidRequest, msg: msg}
}

func requireRoot(ctx context.Context) error {
	c := credFrom(ctx)
	if !c.Known || !c.Admin {
		return &ipcError{status: http.StatusForbidden, code: ipc.CodeForbidden, msg: "this operation requires " + adminHint}
	}
	return nil
}

// serveIPC listens on the unix socket (Windows: named pipe) and serves the API.
func (d *Daemon) serveIPC() (*http.Server, error) {
	ln, err := d.listenIPC()
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, d.Status()) })
	mux.HandleFunc("GET /v1/watch", d.handleWatch)
	mux.HandleFunc("POST /v1/device/session", d.handle(d.deviceSession))
	mux.HandleFunc("POST /v1/up", d.handle(d.up))
	mux.HandleFunc("POST /v1/down", d.handle(d.down))
	mux.HandleFunc("POST /v1/logout", d.handle(d.logout))
	mux.HandleFunc("POST /v1/machine/enroll", d.handle(d.machineEnroll))
	mux.HandleFunc("POST /v1/route-all", d.handle(d.routeAll))
	mux.HandleFunc("GET /v1/networks", d.handleNetworks)
	mux.HandleFunc("GET /v1/resources", d.handleResources)
	mux.HandleFunc("GET /v1/version", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"version": version.Version})
	})

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, credKey{}, peerCred(c))
		},
	}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			d.log.Error("ipc server", "err", err)
		}
	}()
	d.log.Info("ipc listening", "socket", d.opt.Socket)
	return srv, nil
}

// handle wraps a JSON mutation handler returning the new status.
func (d *Daemon) handle(fn func(ctx context.Context, body []byte) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body := make([]byte, 0)
		if r.Body != nil {
			b, err := readAll(r, 1<<20)
			if err != nil {
				writeErr(w, badRequest(err.Error()))
				return
			}
			body = b
		}
		if err := fn(r.Context(), body); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, d.Status())
	}
}

func readAll(r *http.Request, max int64) ([]byte, error) {
	return io.ReadAll(io.LimitReader(r.Body, max))
}

func decodeBody(body []byte, v any) error {
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil
	}
	if err := json.Unmarshal(body, v); err != nil {
		return badRequest("invalid JSON: " + err.Error())
	}
	return nil
}

func (d *Daemon) handleWatch(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, &ipcError{status: 500, msg: "streaming unsupported"})
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(200)
	enc := json.NewEncoder(w)
	last := ""
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		ch := d.changes()
		s := d.Status()
		if j := statusJSON(s); j != last {
			last = j
			if err := enc.Encode(s); err != nil {
				return
			}
			fl.Flush()
		}
		select {
		case <-r.Context().Done():
			return
		case <-ch:
		case <-t.C:
		}
	}
}

// ---- operations ----

func (d *Daemon) currentMode() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.st.Mode
}

func (d *Daemon) deviceSession(ctx context.Context, body []byte) error {
	var req ipc.DeviceSessionRequest
	if err := decodeBody(body, &req); err != nil {
		return err
	}
	req.ServerURL = config.NormalizeServerURL(req.ServerURL)
	if req.ServerURL == "" || req.AccessToken == "" {
		return badRequest("serverUrl and accessToken are required")
	}
	if m := d.currentMode(); m == ipc.ModeMachine || m == ipc.ModeGateway {
		return &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "this host is enrolled as a " + m}
	}
	if d.opt.NetmapFile != "" {
		return &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "daemon runs with a static --netmap-file"}
	}
	d.ctl.Lock()
	defer d.ctl.Unlock()

	cid := oauthclient.ClientCLI
	if c, err := oauthclient.ParseClaims(req.AccessToken); err == nil && c.ClientID != "" {
		cid = c.ClientID
	}
	exp := time.Now().Add(14 * time.Minute)
	if c, err := oauthclient.ParseClaims(req.AccessToken); err == nil && !c.ExpiresAt().IsZero() {
		exp = c.ExpiresAt()
	}
	tok := &oauthclient.Token{AccessToken: req.AccessToken, RefreshToken: req.RefreshToken, TokenType: "Bearer", Expiry: exp}
	if err := d.withState(func(st *state.State) {
		if st.ServerURL != req.ServerURL {
			st.PeerID, st.AgentToken, st.LastMap = "", "", nil
		}
		st.Mode = ipc.ModeDevice
		st.ServerURL = req.ServerURL
		st.OAuth = tok
		st.OAuthClientID = cid
	}); err != nil {
		return err
	}
	return d.createDeviceLocked(ctx, req.NetworkID)
}

// createDeviceLocked calls POST /devices and (re)starts the session.
func (d *Daemon) createDeviceLocked(ctx context.Context, networkID string) error {
	host, osName := sysInfo()
	d.mu.Lock()
	server, pub := d.st.ServerURL, d.st.PublicKey()
	d.mu.Unlock()
	ag := api.NewAgent(server, userTokenSource{d})
	resp, err := ag.CreateDevice(ctx, api.DeviceRequest{NetworkID: networkID, PublicKey: pub, Hostname: host, OS: osName, Version: version.Version})
	if err != nil {
		return err
	}
	netName := ""
	if nets, err := d.joinableNetworks(ctx); err == nil {
		for _, n := range nets {
			if n.ID == resp.NetworkID {
				netName = n.Name
			}
		}
	}
	exp := resp.ExpiresAt
	now := d.deps.Now()
	if err := d.withState(func(st *state.State) {
		if st.NetworkID != resp.NetworkID || st.PeerID != resp.PeerID {
			st.LastMap = nil
		}
		st.PeerID, st.AgentToken, st.NetworkID = resp.PeerID, resp.Token, resp.NetworkID
		st.NetworkName = netName
		st.Name, st.IPv4, st.IPv6 = resp.Name, resp.IPv4, resp.IPv6
		if !exp.IsZero() {
			st.ExpiresAt, st.SessionStartedAt = &exp, &now
		}
		st.Expired, st.Down = false, false
	}); err != nil {
		return err
	}
	d.log.Info("device session established", "peerId", resp.PeerID, "network", resp.NetworkID, "expiresAt", resp.ExpiresAt)
	d.restartSessionLocked()
	return nil
}

func (d *Daemon) up(ctx context.Context, body []byte) error {
	var req ipc.UpRequest
	if err := decodeBody(body, &req); err != nil {
		return err
	}
	mode := d.currentMode()
	if mode != ipc.ModeDevice {
		if err := requireRoot(ctx); err != nil && d.opt.NetmapFile == "" && mode != "" {
			return err
		}
	}
	d.ctl.Lock()
	defer d.ctl.Unlock()
	d.mu.Lock()
	st := *d.st
	d.mu.Unlock()
	if d.opt.NetmapFile == "" {
		switch {
		case st.Mode == "":
			return &ipcError{status: 409, code: ipc.CodeNotConfigured, msg: "not configured: log in (device) or enroll with --key (machine)"}
		case st.Mode == ipc.ModeDevice && (st.Expired || (st.ExpiresAt != nil && !st.ExpiresAt.After(time.Now()))):
			// Renew with the stored login first; only without one is a new sign-in needed.
			d.mu.Lock()
			ok := d.renewable(d.st, &d.rt)
			d.mu.Unlock()
			if !ok {
				return &ipcError{status: 401, code: ipc.CodeSessionExpired, msg: "device session expired; log in again"}
			}
			if err := d.renewDeviceLocked(ctx, false); err != nil {
				if needsLogin(err) {
					return &ipcError{status: 401, code: ipc.CodeSessionExpired, msg: "device session expired; log in again"}
				}
				return fmt.Errorf("device session expired and renewing it failed: %w", err)
			}
			if req.NetworkID != "" && req.NetworkID != st.NetworkID {
				return d.createDeviceLocked(ctx, req.NetworkID)
			}
		case st.Mode == ipc.ModeDevice && st.AgentToken == "":
			return &ipcError{status: 401, code: ipc.CodeNeedsLogin, msg: "not logged in"}
		case st.Mode == ipc.ModeDevice && req.NetworkID != "" && req.NetworkID != st.NetworkID:
			return d.createDeviceLocked(ctx, req.NetworkID)
		}
	}
	if err := d.withState(func(s *state.State) { s.Down = false }); err != nil {
		return err
	}
	d.restartSessionLocked()
	return nil
}

// routeAll stores the user's choice to route all traffic through the tunnel and re-applies the current map.
func (d *Daemon) routeAll(ctx context.Context, body []byte) error {
	var req ipc.RouteAllRequest
	if err := decodeBody(body, &req); err != nil {
		return err
	}
	mode := d.currentMode()
	if d.opt.Gateway {
		mode = ipc.ModeGateway
	}
	switch mode {
	case ipc.ModeGateway:
		return &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "the gateway does not route its own traffic through a tunnel"}
	case ipc.ModeMachine:
		if err := requireRoot(ctx); err != nil {
			return err
		}
	}
	d.ctl.Lock()
	defer d.ctl.Unlock()
	if err := d.withState(func(s *state.State) {
		s.RouteAll = req.Enabled
		if req.ExitProfile != nil {
			s.ExitProfile = *req.ExitProfile
		}
	}); err != nil {
		return err
	}
	d.mu.Lock()
	d.rt.exitSync.failed, d.rt.exitSync.next = "", time.Time{} // a new choice is worth a new try
	profile := d.st.ExitProfile
	d.mu.Unlock()
	d.log.Info("route all traffic", "enabled", req.Enabled, "exitProfile", profile)
	d.requestReapply()
	return nil
}

func (d *Daemon) down(ctx context.Context, _ []byte) error {
	if m := d.currentMode(); m != ipc.ModeDevice && m != "" {
		if err := requireRoot(ctx); err != nil {
			return err
		}
	}
	d.ctl.Lock()
	defer d.ctl.Unlock()
	d.stopSessionLocked(true)
	return d.withState(func(s *state.State) { s.Down = true })
}

func (d *Daemon) logout(ctx context.Context, _ []byte) error {
	mode := d.currentMode()
	if mode != ipc.ModeDevice {
		if err := requireRoot(ctx); err != nil {
			return err
		}
	}
	d.ctl.Lock()
	defer d.ctl.Unlock()
	d.mu.Lock()
	st := *d.st
	d.mu.Unlock()
	d.stopSessionLocked(true)
	if st.Mode == ipc.ModeDevice && st.ServerURL != "" {
		cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if st.AgentToken != "" {
			if err := api.NewAgent(st.ServerURL, api.StaticToken(st.AgentToken)).DeleteSelf(cctx); err != nil {
				d.log.Warn("end device session on server", "err", err)
			}
		}
		if st.OAuth != nil && st.OAuth.RefreshToken != "" {
			cid := st.OAuthClientID
			if cid == "" {
				cid = oauthclient.ClientCLI
			}
			if err := oauthclient.New(st.ServerURL, cid).Revoke(cctx, st.OAuth.RefreshToken); err != nil {
				d.log.Warn("revoke refresh token", "err", err)
			}
		}
	}
	return d.withState(func(s *state.State) {
		keep := s.Mode
		server := s.ServerURL
		s.ClearSession()
		if keep == ipc.ModeDevice {
			s.Mode, s.ServerURL = keep, server
		}
	})
}

func (d *Daemon) machineEnroll(ctx context.Context, body []byte) error {
	if err := requireRoot(ctx); err != nil {
		return err
	}
	var req ipc.MachineEnrollRequest
	if err := decodeBody(body, &req); err != nil {
		return err
	}
	req.ServerURL = config.NormalizeServerURL(req.ServerURL)
	if req.RouteMode == "" {
		req.RouteMode = "masquerade"
	}
	if req.RouteMode != "masquerade" && req.RouteMode != "routed" {
		return badRequest("routeMode must be masquerade or routed")
	}
	if d.opt.Gateway {
		return &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "this daemon runs as gateway"}
	}
	if req.ExitEgress != nil && *req.ExitEgress != "" && !validIfaceName(*req.ExitEgress) {
		return badRequest("exitEgress must be an interface name")
	}
	if req.AdvertiseExit != nil && *req.AdvertiseExit {
		if _, ok := d.deps.Host.(wg.Exits); !ok {
			return &ipcError{status: 400, code: "EXIT_NOT_SUPPORTED", msg: "exit nodes are only supported on Linux"}
		}
	}
	d.ctl.Lock()
	defer d.ctl.Unlock()
	d.mu.Lock()
	st := *d.st
	advertiseExit, exitEgress := st.AdvertiseExit, st.ExitEgress
	if req.AdvertiseExit != nil {
		advertiseExit = *req.AdvertiseExit
	}
	if req.ExitEgress != nil {
		exitEgress = *req.ExitEgress
	}
	healthy := d.rt.fatal == "" // a revoked/disabled enrollment must not count as "already enrolled"
	d.mu.Unlock()

	if st.Mode == ipc.ModeMachine && st.AgentToken != "" && healthy && !req.Force && (req.ServerURL == "" || req.ServerURL == st.ServerURL) {
		// Already enrolled: update advertised routes and come up.
		if err := d.withState(func(s *state.State) {
			if req.AdvertiseRoutes != nil {
				s.AdvertiseRoutes, s.RouteMode = req.AdvertiseRoutes, req.RouteMode
			}
			s.AdvertiseExit, s.ExitEgress = advertiseExit, exitEgress
			s.Down = false
		}); err != nil {
			return err
		}
		d.restartSessionLocked()
		return nil
	}
	if req.ServerURL == "" {
		req.ServerURL = st.ServerURL
	}
	if req.ServerURL == "" || req.EnrollmentKey == "" {
		return badRequest("serverUrl and enrollmentKey are required (this machine is not enrolled)")
	}
	host, osName := sysInfo()
	resp, err := api.NewAgent(req.ServerURL, nil).Enroll(ctx, api.EnrollRequest{
		EnrollmentKey: req.EnrollmentKey, PublicKey: st.PublicKey(), Hostname: host, Name: req.Name,
		OS: osName, Version: version.Version, AdvertiseRoutes: req.AdvertiseRoutes, Tags: req.Tags,
		AdvertiseExit: advertiseExit, ExitEgress: exitEgress,
	})
	if err != nil {
		return err
	}
	if resp.Kind == ipc.ModeGateway {
		return &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "this is a gateway key; run `wrn daemon --gateway --key …` instead"}
	}
	d.stopSessionLocked(true)
	if err := d.withState(func(s *state.State) {
		s.ClearSession()
		s.PrivateKey = st.PrivateKey
		s.Mode = ipc.ModeMachine
		s.ServerURL = req.ServerURL
		s.PeerID, s.AgentToken, s.NetworkID = resp.PeerID, resp.Token, resp.NetworkID
		s.Name, s.IPv4, s.IPv6 = resp.Name, resp.IPv4, resp.IPv6
		s.AdvertiseRoutes, s.RouteMode = req.AdvertiseRoutes, req.RouteMode
		s.AdvertiseExit, s.ExitEgress = advertiseExit, exitEgress
	}); err != nil {
		return err
	}
	d.log.Info("machine enrolled", "peerId", resp.PeerID, "name", resp.Name, "ipv4", resp.IPv4, "ipv6", resp.IPv6)
	d.restartSessionLocked()
	return nil
}

func (d *Daemon) joinableNetworks(ctx context.Context) ([]ipc.Network, error) {
	d.mu.Lock()
	server := d.st.ServerURL
	d.mu.Unlock()
	var l api.List[ipc.Network]
	adm := api.NewAdmin(server, userTokenSource{d})
	if _, err := adm.Get(ctx, "/networks?joinable=true", &l); err != nil {
		return nil, err
	}
	if l.Items == nil {
		l.Items = []ipc.Network{}
	}
	return l.Items, nil
}

func (d *Daemon) handleNetworks(w http.ResponseWriter, r *http.Request) {
	if d.currentMode() != ipc.ModeDevice {
		writeErr(w, &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "networks are only available in device mode"})
		return
	}
	items, err := d.joinableNetworks(r.Context())
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, ipc.NetworkList{Items: items})
}

func (d *Daemon) handleResources(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	server, peer, mode := d.st.ServerURL, d.st.PeerID, d.st.Mode
	d.mu.Unlock()
	if mode != ipc.ModeDevice {
		writeErr(w, &ipcError{status: 409, code: ipc.CodeWrongMode, msg: "resources are only available in device mode"})
		return
	}
	adm := api.NewAdmin(server, userTokenSource{d})
	var l ipc.ResourceList
	if _, err := adm.Get(r.Context(), "/me/resources"+api.Query("peerId", peer), &l); err != nil {
		writeErr(w, err)
		return
	}
	if l.Items == nil {
		l.Items = []ipc.Resource{}
	}
	writeJSON(w, 200, l)
}

// validIfaceName accepts Linux interface names (contracts §4: egress).
func validIfaceName(s string) bool {
	if len(s) == 0 || len(s) > 15 {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("_.@:-", c)) {
			return false
		}
	}
	return true
}
