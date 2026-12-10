package ipc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"syscall"
	"time"
)

// Client talks to the daemon over its unix socket (Windows: named pipe).
type Client struct {
	socket string
	http   *http.Client // short requests
	stream *http.Client // long-lived /v1/watch (no overall timeout)
}

// SocketPath returns $WARRENER_SOCKET or DefaultSocket.
func SocketPath() string {
	if s := os.Getenv("WARRENER_SOCKET"); s != "" {
		return s
	}
	return DefaultSocket
}

// New returns a client for the given socket ("" = SocketPath()).
func New(socket string) *Client {
	if socket == "" {
		socket = SocketPath()
	}
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) { return dialDaemon(ctx, socket) }
	return &Client{
		socket: socket,
		http: &http.Client{
			Timeout:   30 * time.Second,
			Transport: &http.Transport{DialContext: dial, MaxIdleConns: 2, IdleConnTimeout: 30 * time.Second},
		},
		stream: &http.Client{
			Transport: &http.Transport{DialContext: dial, DisableKeepAlives: true},
		},
	}
}

// Socket returns the socket path the client dials.
func (c *Client) Socket() string { return c.socket }

// APIError is a non-2xx daemon response (body per contracts §0).
type APIError struct {
	StatusCode int    `json:"statusCode"`
	Err        string `json:"error"`
	Message    string `json:"message"`
	Code       string `json:"code,omitempty"`
}

func (e *APIError) Error() string {
	msg := e.Message
	if msg == "" {
		msg = e.Err
	}
	if msg == "" {
		msg = http.StatusText(e.StatusCode)
	}
	if e.Code != "" {
		return fmt.Sprintf("daemon: %s (%s)", msg, e.Code)
	}
	return "daemon: " + msg
}

// NeedsLogin reports whether err means the daemon has no usable user session.
func NeedsLogin(err error) bool {
	var ae *APIError
	if !errors.As(err, &ae) {
		return false
	}
	switch ae.Code {
	case "NEEDS_LOGIN", "SESSION_EXPIRED", "NOT_CONFIGURED", "LOGIN_REQUIRED", "TOKEN_REVOKED":
		return true
	}
	return ae.StatusCode == http.StatusUnauthorized
}

// UnavailableReason classifies errors reaching the socket:
// "not_running" (missing socket or pipe / refused), "permission" (Linux: not in group warrener;
// Windows: the pipe denied access or is not owned by Administrators) or "" (reachable / other error).
func UnavailableReason(err error) string {
	if err == nil {
		return ""
	}
	var ae *APIError
	if errors.As(err, &ae) {
		return ""
	}
	switch {
	case errors.Is(err, fs.ErrPermission), errors.Is(err, syscall.EACCES), errors.Is(err, syscall.EPERM):
		return "permission"
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOENT), errors.Is(err, syscall.ECONNREFUSED),
		errors.Is(err, syscall.ENOTSOCK):
		return "not_running"
	}
	var ne *net.OpError
	if errors.As(err, &ne) && ne.Op == "dial" {
		return "not_running"
	}
	return ""
}

func (c *Client) do(ctx context.Context, method, path string, body, out any) error {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://wrn"+path, r)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if err := checkResponse(res); err != nil {
		return err
	}
	if out == nil || res.StatusCode == http.StatusNoContent {
		_, _ = io.Copy(io.Discard, res.Body)
		return nil
	}
	return json.NewDecoder(res.Body).Decode(out)
}

func checkResponse(res *http.Response) error {
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return nil
	}
	ae := &APIError{}
	b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if len(b) > 0 && json.Unmarshal(b, ae) != nil {
		ae.Message = string(bytes.TrimSpace(b))
	}
	ae.StatusCode = res.StatusCode
	return ae
}

// Status returns the current daemon status.
func (c *Client) Status(ctx context.Context) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodGet, "/v1/status", nil, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// DeviceSession hands the tokens from an interactive login to the daemon.
func (c *Client) DeviceSession(ctx context.Context, req DeviceSessionRequest) error {
	return c.do(ctx, http.MethodPost, "/v1/device/session", req, nil)
}

// Up connects this device (networkID "" = the server's default for the user).
func (c *Client) Up(ctx context.Context, networkID string) error {
	return c.do(ctx, http.MethodPost, "/v1/up", upRequest{NetworkID: networkID}, nil)
}

// Down disconnects but keeps the session.
func (c *Client) Down(ctx context.Context) error {
	return c.do(ctx, http.MethodPost, "/v1/down", struct{}{}, nil)
}

// RouteAll turns routing all traffic through Warrener on or off. It returns the new status, or nil
// when the daemon answered without a body.
func (c *Client) RouteAll(ctx context.Context, enabled bool) (*Status, error) {
	return c.SetRouteAll(ctx, RouteAllRequest{Enabled: enabled})
}

// SetRouteAll sends a full POST /v1/route-all (with the way out when req.ExitProfile is set). It
// returns the new status, or nil when the daemon answered without a body.
func (c *Client) SetRouteAll(ctx context.Context, req RouteAllRequest) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/route-all", req, &s); err != nil {
		return nil, err
	}
	if s.State == "" {
		return nil, nil
	}
	return &s, nil
}

// Logout ends the device session.
func (c *Client) Logout(ctx context.Context) error {
	return c.do(ctx, http.MethodPost, "/v1/logout", struct{}{}, nil)
}

// Networks lists the networks the user may join.
func (c *Client) Networks(ctx context.Context) ([]Network, error) {
	var r itemsResponse[Network]
	if err := c.do(ctx, http.MethodGet, "/v1/networks", nil, &r); err != nil {
		return nil, err
	}
	if r.Items == nil {
		r.Items = []Network{}
	}
	return r.Items, nil
}

// Resources lists what this device may reach according to policy.
func (c *Client) Resources(ctx context.Context) ([]Resource, error) {
	var r itemsResponse[Resource]
	if err := c.do(ctx, http.MethodGet, "/v1/resources", nil, &r); err != nil {
		return nil, err
	}
	if r.Items == nil {
		r.Items = []Resource{}
	}
	for i := range r.Items {
		if r.Items[i].Services == nil {
			r.Items[i].Services = []Service{}
		}
	}
	return r.Items, nil
}

// Watch streams status objects (NDJSON) to fn until ctx ends or the stream breaks.
// It always returns a non-nil error (ctx.Err() on cancellation, io.EOF when the daemon closed the stream).
func (c *Client) Watch(ctx context.Context, fn func(Status)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://wrn/v1/watch", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/x-ndjson")
	res, err := c.stream.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if err := checkResponse(res); err != nil {
		return err
	}
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue // keep-alive
		}
		var s Status
		if err := json.Unmarshal(line, &s); err != nil {
			continue // tolerate a malformed line rather than dropping the stream
		}
		fn(s)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := sc.Err(); err != nil {
		return err
	}
	return io.EOF
}
