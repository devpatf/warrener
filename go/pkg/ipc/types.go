// Package ipc contains the types and the client of the local daemon API
// (docs/contracts.md §5): HTTP/1.1 over the unix socket /run/warrener/wrn.sock
// (Windows: the named pipe \\.\pipe\warrener).
package ipc

import (
	"os"
	"time"
)

// SocketPath returns $WARRENER_SOCKET or DefaultSocket.
func SocketPath() string {
	if s := os.Getenv("WARRENER_SOCKET"); s != "" {
		return s
	}
	return DefaultSocket
}

// States reported by GET /v1/status.
const (
	StateUnconfigured = "unconfigured"
	StateLoggedOut    = "logged_out"
	StateConnecting   = "connecting"
	// StateDisconnected: configured/logged in, but the tunnel is down (`wrn down`).
	StateDisconnected = "disconnected"
	StateConnected    = "connected"
	StateExpired      = "expired"
	StateError        = "error"
)

// Modes of the daemon.
const (
	ModeDevice  = "device"
	ModeMachine = "machine"
	ModeGateway = "gateway"
)

// Status is the body of GET /v1/status and each line of GET /v1/watch.
type Status struct {
	State     string       `json:"state"`
	Mode      string       `json:"mode"`
	ServerURL string       `json:"serverUrl,omitempty"`
	Peer      *PeerInfo    `json:"peer,omitempty"`
	Network   *NetworkRef  `json:"network,omitempty"`
	Gateway   *GatewayInfo `json:"gateway,omitempty"`
	ExpiresAt *time.Time   `json:"expiresAt,omitempty"`
	// AutoRenew: device mode with a stored user login; the daemon renews the device session
	// before expiresAt by itself, so no interactive sign-in is needed while the login lasts.
	AutoRenew bool   `json:"autoRenew,omitempty"`
	Error     string `json:"error,omitempty"`
	Version   string `json:"version"`
	// Instance ("default" or the name) and its WireGuard interface (several daemons per host).
	Instance  string `json:"instance,omitempty"`
	Interface string `json:"interface,omitempty"`
	// RouteAll is the user's choice to send all traffic through Warrener (POST /v1/route-all).
	RouteAll bool `json:"routeAll,omitempty"`
	// RouteAllAllowed: the current map allows the chosen way out (the gateway's uplink: internet; a profile:
	// listed in ExitProfiles).
	RouteAllAllowed bool `json:"routeAllAllowed,omitempty"`
	// InternetAllowed: the current map says internet: true (the gateway's uplink is allowed).
	InternetAllowed bool `json:"internetAllowed,omitempty"`
	// RouteAllActive: both, and the default route through the tunnel is in place (with a profile: the gateway
	// steers this peer already).
	RouteAllActive bool `json:"routeAllActive,omitempty"`
	// ExitProfile is the chosen way out ("" = the gateway's uplink); ExitProfiles the profiles the map offers.
	ExitProfile  string        `json:"exitProfile,omitempty"`
	ExitProfiles []ExitProfile `json:"exitProfiles,omitempty"`
	// ExitNode is set while this machine advertises itself as exit node.
	ExitNode *ExitNode `json:"exitNode,omitempty"`
}

// PeerInfo describes the local peer.
type PeerInfo struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	IPv4    string `json:"ipv4"`
	IPv6    string `json:"ipv6"`
	DNSName string `json:"dnsName"`
}

// NetworkRef identifies a network.
type NetworkRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// GatewayInfo is the tunnel to the hub as seen locally.
type GatewayInfo struct {
	Endpoint      string     `json:"endpoint"`
	LastHandshake *time.Time `json:"lastHandshake,omitempty"`
	RxBytes       int64      `json:"rxBytes"`
	TxBytes       int64      `json:"txBytes"`
}

// DeviceSessionRequest hands OAuth tokens obtained by the CLI/desktop to the daemon.
type DeviceSessionRequest struct {
	ServerURL    string `json:"serverUrl"`
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	NetworkID    string `json:"networkId,omitempty"`
}

// UpRequest is the body of POST /v1/up.
type UpRequest struct {
	NetworkID string `json:"networkId,omitempty"`
}

// ExitProfile is an exit profile the map offers.
type ExitProfile struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ExitNode is the exit-node state of a machine.
type ExitNode struct {
	Status   string `json:"status"` // pending | approved | rejected | disabled ("" = not known to the server yet)
	Egress   string `json:"egress,omitempty"`
	EgressUp *bool  `json:"egressUp,omitempty"`
}

// RouteAllRequest is the body of POST /v1/route-all.
type RouteAllRequest struct {
	Enabled bool `json:"enabled"`
	// ExitProfile chooses the way out: "" = the gateway's uplink, a profile id; nil keeps the choice.
	ExitProfile *string `json:"exitProfile,omitempty"`
}

// MachineEnrollRequest is the body of POST /v1/machine/enroll (root only).
type MachineEnrollRequest struct {
	ServerURL       string   `json:"serverUrl"`
	EnrollmentKey   string   `json:"enrollmentKey"`
	Name            string   `json:"name,omitempty"`
	Tags            []string `json:"tags,omitempty"`
	AdvertiseRoutes []string `json:"advertiseRoutes,omitempty"`
	// RouteMode applies to all advertised routes: "masquerade" (default) or "routed".
	RouteMode string `json:"routeMode,omitempty"`
	// AdvertiseExit offers this machine as exit node (Linux), ExitEgress the interface its traffic leaves
	// through; nil keeps the current setting.
	AdvertiseExit *bool   `json:"advertiseExit,omitempty"`
	ExitEgress    *string `json:"exitEgress,omitempty"`
	// Force re-enrolls even if the daemon is already enrolled with this server.
	// Without it an enrolled daemon only updates its advertised routes and comes up.
	Force bool `json:"force,omitempty"`
}

// Network is an item of GET /v1/networks.
type Network struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color"`
}

// NetworkList is the body of GET /v1/networks.
type NetworkList struct {
	Items []Network `json:"items"`
}

// Service is a protocol (+ ports) of a reachable resource.
type Service struct {
	Protocol string `json:"protocol"`
	Ports    string `json:"ports,omitempty"`
}

// Resource is an item of GET /v1/resources.
type Resource struct {
	Name     string    `json:"name"`
	DNSName  string    `json:"dnsName,omitempty"`
	Address  string    `json:"address"`
	CIDR     string    `json:"cidr,omitempty"`
	Services []Service `json:"services"`
	Via      string    `json:"via"`
}

// ResourceList is the body of GET /v1/resources.
type ResourceList struct {
	Items []Resource `json:"items"`
}

// ErrorBody is returned with non-2xx responses.
type ErrorBody struct {
	StatusCode int    `json:"statusCode"`
	Error      string `json:"error"`
	Message    string `json:"message"`
	Code       string `json:"code,omitempty"`
}

// Error codes returned by the daemon.
const (
	CodeNeedsLogin      = "NEEDS_LOGIN"
	CodeSessionExpired  = "SESSION_EXPIRED"
	CodeForbidden       = "FORBIDDEN"
	CodeWrongMode       = "WRONG_MODE"
	CodeServerError     = "SERVER_ERROR"
	CodeInvalidRequest  = "INVALID_REQUEST"
	CodeNotConfigured   = "NOT_CONFIGURED"
	CodeAlreadyEnrolled = "ALREADY_ENROLLED"
)
