package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/devpatf/warrener/go/pkg/netmap"
)

// Agent API 401 codes that require tearing down the tunnel.
const (
	CodeTokenRevoked   = "TOKEN_REVOKED"
	CodeSessionExpired = "SESSION_EXPIRED"
	CodePeerDisabled   = "PEER_DISABLED"
)

// EnrollRequest is the body of POST /enroll.
type EnrollRequest struct {
	EnrollmentKey   string   `json:"enrollmentKey"`
	PublicKey       string   `json:"publicKey"`
	Hostname        string   `json:"hostname"`
	Name            string   `json:"name,omitempty"`
	OS              string   `json:"os"`
	Version         string   `json:"version"`
	AdvertiseRoutes []string `json:"advertiseRoutes,omitempty"`
	AdvertiseExit   bool     `json:"advertiseExit,omitempty"`
	ExitEgress      string   `json:"exitEgress,omitempty"`
	Tags            []string `json:"tags,omitempty"`
	Endpoint        string   `json:"endpoint,omitempty"`
	ListenPort      int      `json:"listenPort,omitempty"`
}

// EnrollResponse is the union of the machine and gateway responses.
type EnrollResponse struct {
	Kind      string `json:"kind"`
	PeerID    string `json:"peerId,omitempty"`
	GatewayID string `json:"gatewayId,omitempty"`
	Token     string `json:"token"`
	NetworkID string `json:"networkId,omitempty"`
	Name      string `json:"name,omitempty"`
	IPv4      string `json:"ipv4,omitempty"`
	IPv6      string `json:"ipv6,omitempty"`
}

// DeviceRequest is the body of POST /devices.
type DeviceRequest struct {
	NetworkID string `json:"networkId,omitempty"`
	PublicKey string `json:"publicKey"`
	Hostname  string `json:"hostname"`
	OS        string `json:"os"`
	Version   string `json:"version"`
}

// DeviceResponse is the answer of POST /devices.
type DeviceResponse struct {
	PeerID    string    `json:"peerId"`
	Token     string    `json:"token"`
	NetworkID string    `json:"networkId"`
	Name      string    `json:"name"`
	IPv4      string    `json:"ipv4"`
	IPv6      string    `json:"ipv6"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// WGPeerStatus is one WireGuard peer in POST /status.
type WGPeerStatus struct {
	PublicKey     string `json:"publicKey"`
	LastHandshake string `json:"lastHandshake,omitempty"`
	RxBytes       int64  `json:"rxBytes"`
	TxBytes       int64  `json:"txBytes"`
	Endpoint      string `json:"endpoint,omitempty"`
}

// PolicyCounter is one nft counter in POST /status.
type PolicyCounter struct {
	PolicyID string `json:"policyId"`
	Packets  int64  `json:"packets"`
	Bytes    int64  `json:"bytes"`
}

// StatusReport is the body of POST /status.
type StatusReport struct {
	AppliedRevision int64           `json:"appliedRevision"`
	AppliedHash     string          `json:"appliedHash"`
	Error           string          `json:"error,omitempty"`
	Version         string          `json:"version"`
	UptimeSeconds   int64           `json:"uptimeSeconds"`
	WG              []WGPeerStatus  `json:"wg,omitempty"`
	PolicyCounters  []PolicyCounter `json:"policyCounters,omitempty"`
	Exit            *ExitStatus     `json:"exit,omitempty"`
}

// ExitStatus is the exit-node part of POST /status.
type ExitStatus struct {
	EgressUp bool `json:"egressUp"`
}

// ExitNodeInfo is the exit node returned by PUT /exit.
type ExitNodeInfo struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Slot   int    `json:"slot"`
	Egress string `json:"egress,omitempty"`
}

// RouteAdvert is one entry of PUT /routes.
type RouteAdvert struct {
	CIDR string `json:"cidr"`
	Mode string `json:"mode,omitempty"`
}

// Route as returned by PUT /routes.
type Route struct {
	ID     string `json:"id"`
	CIDR   string `json:"cidr"`
	Mode   string `json:"mode"`
	Status string `json:"status"`
}

// Agent is the agent API client.
type Agent struct {
	c    *Client
	poll *http.Client
}

// NewAgent returns an agent client; token may be empty for /enroll and is
// usually a wgt_/wpt_ token, or an OAuth access token source for /devices.
func NewAgent(serverURL string, ts TokenSource) *Agent {
	c := New(serverURL, "/api/agent/v1", ts)
	return &Agent{c: c, poll: &http.Client{Timeout: 75 * time.Second, Transport: c.HTTP.Transport}}
}

// SetHTTPClient overrides the HTTP clients (tests, custom TLS).
func (a *Agent) SetHTTPClient(hc *http.Client, poll *http.Client) {
	a.c.HTTP = hc
	if poll != nil {
		a.poll = poll
	}
}

// Enroll enrolls a machine or gateway.
func (a *Agent) Enroll(ctx context.Context, req EnrollRequest) (*EnrollResponse, error) {
	var out EnrollResponse
	if _, err := a.c.Do(ctx, http.MethodPost, "/enroll", req, &out); err != nil {
		return nil, err
	}
	if out.Token == "" {
		return nil, fmt.Errorf("enroll: response without token")
	}
	return &out, nil
}

// CreateDevice creates or renews a device session (bearer = OAuth access token).
func (a *Agent) CreateDevice(ctx context.Context, req DeviceRequest) (*DeviceResponse, error) {
	var out DeviceResponse
	if _, err := a.c.Do(ctx, http.MethodPost, "/devices", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// DeleteSelf ends the device session.
func (a *Agent) DeleteSelf(ctx context.Context) error {
	_, err := a.c.Do(ctx, http.MethodDelete, "/devices/self", nil, nil)
	return err
}

// Netmap long-polls for a new map. It returns (nil, nil) on 304.
func (a *Agent) Netmap(ctx context.Context, since int64, hash string) (*netmap.Envelope, error) {
	path := "/netmap" + Query("since", fmt.Sprint(since), "hash", hash)
	var env netmap.Envelope
	status, err := a.c.DoHTTP(ctx, a.poll, http.MethodGet, path, nil, &env)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNotModified {
		return nil, nil
	}
	if len(env.Map) == 0 || string(env.Map) == "null" {
		return nil, fmt.Errorf("netmap: response without map")
	}
	return &env, nil
}

// Status posts a status report.
func (a *Agent) Status(ctx context.Context, rep StatusReport) error {
	_, err := a.c.Do(ctx, http.MethodPost, "/status", rep, nil)
	return err
}

// PutRoutes sets the advertised routes.
func (a *Agent) PutRoutes(ctx context.Context, routes []RouteAdvert) ([]Route, error) {
	var out struct {
		Routes []Route `json:"routes"`
	}
	if routes == nil {
		routes = []RouteAdvert{}
	}
	if _, err := a.c.Do(ctx, http.MethodPut, "/routes", map[string]any{"advertise": routes}, &out); err != nil {
		return nil, err
	}
	return out.Routes, nil
}

// PutExit offers this machine as exit node (or withdraws it).
func (a *Agent) PutExit(ctx context.Context, advertise bool, egress string) (*ExitNodeInfo, error) {
	var out struct {
		Exit *ExitNodeInfo `json:"exit"`
	}
	body := map[string]any{"advertise": advertise}
	if egress != "" {
		body["egress"] = egress
	}
	if _, err := a.c.Do(ctx, http.MethodPut, "/exit", body, &out); err != nil {
		return nil, err
	}
	return out.Exit, nil
}

// PutExitProfile tells the server which exit profile this peer routes all its traffic with ("" = none).
func (a *Agent) PutExitProfile(ctx context.Context, profileID string) error {
	var id any
	if profileID != "" {
		id = profileID
	}
	_, err := a.c.Do(ctx, http.MethodPut, "/exit-profile", map[string]any{"profileId": id}, nil)
	return err
}

// RawJSON is a helper for proxies.
type RawJSON = json.RawMessage
