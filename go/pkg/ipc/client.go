package ipc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

// Error is a non-2xx answer from the daemon.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("daemon: %s (%s)", e.Message, e.Code)
	}
	return "daemon: " + e.Message
}

// IsCode reports whether err is a daemon error with the given code.
func IsCode(err error, code string) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == code
}

// Client talks to the daemon over its unix socket (Windows: named pipe).
type Client struct {
	socket string
	http   *http.Client
	stream *http.Client
}

// NewClient returns a client for socket (empty = SocketPath()).
func NewClient(socket string) *Client {
	if socket == "" {
		socket = SocketPath()
	}
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) { return Dial(ctx, socket) }
	tr := &http.Transport{DialContext: dial, MaxIdleConns: 2}
	return &Client{
		socket: socket,
		http:   &http.Client{Transport: tr, Timeout: 90 * time.Second},
		stream: &http.Client{Transport: &http.Transport{DialContext: dial}},
	}
}

// Socket returns the socket path.
func (c *Client) Socket() string { return c.socket }

func (c *Client) do(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://wrn"+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("connect to daemon at %s: %w", c.socket, err)
	}
	defer resp.Body.Close()
	return decode(resp, out)
}

func decode(resp *http.Response, out any) error {
	if resp.StatusCode >= 300 {
		var eb ErrorBody
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
		if json.Unmarshal(b, &eb) != nil || eb.Message == "" {
			eb.Message = http.StatusText(resp.StatusCode)
		}
		return &Error{Status: resp.StatusCode, Code: eb.Code, Message: eb.Message}
	}
	if out == nil || resp.StatusCode == http.StatusNoContent {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// Status returns the current daemon status.
func (c *Client) Status(ctx context.Context) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodGet, "/v1/status", nil, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// DeviceSession hands a fresh OAuth login to the daemon and connects.
func (c *Client) DeviceSession(ctx context.Context, req DeviceSessionRequest) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/device/session", req, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// Up connects (optionally to another network).
func (c *Client) Up(ctx context.Context, req UpRequest) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/up", req, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// Down disconnects but keeps the session.
func (c *Client) Down(ctx context.Context) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/down", struct{}{}, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// RouteAll turns routing all traffic through Warrener on or off.
func (c *Client) RouteAll(ctx context.Context, enabled bool) (*Status, error) {
	return c.SetRouteAll(ctx, RouteAllRequest{Enabled: enabled})
}

// SetRouteAll sets routing all traffic and, with ExitProfile, the way out.
func (c *Client) SetRouteAll(ctx context.Context, req RouteAllRequest) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/route-all", req, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// Logout ends the device session.
func (c *Client) Logout(ctx context.Context) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/logout", struct{}{}, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// MachineEnroll enrolls the host as a machine (caller must be root).
func (c *Client) MachineEnroll(ctx context.Context, req MachineEnrollRequest) (*Status, error) {
	var s Status
	if err := c.do(ctx, http.MethodPost, "/v1/machine/enroll", req, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// Networks lists the networks the logged-in user may join.
func (c *Client) Networks(ctx context.Context) ([]Network, error) {
	var l NetworkList
	if err := c.do(ctx, http.MethodGet, "/v1/networks", nil, &l); err != nil {
		return nil, err
	}
	return l.Items, nil
}

// Resources lists what this device may reach.
func (c *Client) Resources(ctx context.Context) ([]Resource, error) {
	var l ResourceList
	if err := c.do(ctx, http.MethodGet, "/v1/resources", nil, &l); err != nil {
		return nil, err
	}
	return l.Items, nil
}

// Watch streams status changes until ctx ends or fn returns false. The first
// status is delivered immediately.
func (c *Client) Watch(ctx context.Context, fn func(Status) bool) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://wrn/v1/watch", nil)
	if err != nil {
		return err
	}
	resp, err := c.stream.Do(req)
	if err != nil {
		return fmt.Errorf("connect to daemon at %s: %w", c.socket, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return decode(resp, nil)
	}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var s Status
		if err := json.Unmarshal(line, &s); err != nil {
			return fmt.Errorf("watch: %w", err)
		}
		if !fn(s) {
			return nil
		}
	}
	if ctx.Err() != nil {
		return nil
	}
	return sc.Err()
}
