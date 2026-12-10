// Package ipc is a small client for the local `wrn daemon` API (docs/contracts.md §5):
// HTTP/1.1 with JSON bodies over the unix socket /run/warrener/wrn.sock (Windows: the named pipe
// \\.\pipe\warrener).
//
// It deliberately mirrors the contract instead of importing go/pkg/ipc so the desktop app
// can be built independently; the types are wire-compatible and can be swapped later.
package ipc

import "time"

// State is the daemon's connection state.
type State string

const (
	StateUnconfigured State = "unconfigured"
	StateLoggedOut    State = "logged_out"
	StateConnecting   State = "connecting"
	// StateDisconnected: logged in / enrolled, but the tunnel is down (after `down`).
	StateDisconnected State = "disconnected"
	StateConnected    State = "connected"
	StateExpired      State = "expired"
	StateError        State = "error"
)

// Status is the body of GET /v1/status and every line of GET /v1/watch.
type Status struct {
	State     State       `json:"state"`
	Mode      string      `json:"mode,omitempty"` // device | machine | gateway
	ServerURL string      `json:"serverUrl,omitempty"`
	Peer      *Peer       `json:"peer,omitempty"`
	Network   *NetworkRef `json:"network,omitempty"`
	Gateway   *Gateway    `json:"gateway,omitempty"`
	ExpiresAt *time.Time  `json:"expiresAt,omitempty"`
	// AutoRenew: the daemon renews the device session by itself (it holds the user's login),
	// so expiresAt is not a sign-in deadline.
	AutoRenew bool   `json:"autoRenew,omitempty"`
	Error     string `json:"error,omitempty"`
	Version   string `json:"version,omitempty"`
	// RouteAll is the user's choice to send all traffic through Warrener (POST /v1/route-all);
	// the daemon keeps it across restarts and sessions.
	RouteAll bool `json:"routeAll,omitempty"`
	// RouteAllAllowed: the current network map allows the chosen way out (the gateway's uplink:
	// InternetAllowed; an exit profile: listed in ExitProfiles).
	RouteAllAllowed bool `json:"routeAllAllowed,omitempty"`
	// InternetAllowed: the map lets this device reach the internet through the gateway's own uplink.
	InternetAllowed bool `json:"internetAllowed,omitempty"`
	// RouteAllActive: both, and the default route through the tunnel is in place (with an exit
	// profile only once the gateway steers this peer accordingly).
	RouteAllActive bool `json:"routeAllActive,omitempty"`
	// ExitProfile is the chosen way out while routing all traffic: an exit profile id, or empty for
	// the gateway's own uplink.
	ExitProfile string `json:"exitProfile,omitempty"`
	// ExitProfiles are the exit profiles the current network map offers this peer.
	ExitProfiles []ExitProfile `json:"exitProfiles,omitempty"`
	// ExitNode is set when this machine advertises itself as an exit node.
	ExitNode *ExitNode `json:"exitNode,omitempty"`
}

// ExitProfile is a way out to the internet an administrator defined (which traffic leaves through
// which exit node).
type ExitProfile struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ExitNode is this machine's own exit-node state.
type ExitNode struct {
	Status   string `json:"status"` // pending | approved | rejected | disabled
	Egress   string `json:"egress,omitempty"`
	EgressUp *bool  `json:"egressUp,omitempty"`
}

// OfferedProfile returns the offered exit profile with id, or nil.
func (s *Status) OfferedProfile(id string) *ExitProfile {
	for i := range s.ExitProfiles {
		if s.ExitProfiles[i].ID == id {
			return &s.ExitProfiles[i]
		}
	}
	return nil
}

// Peer is this host's own peer as seen by the daemon.
type Peer struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	IPv4    string `json:"ipv4"`
	IPv6    string `json:"ipv6"`
	DNSName string `json:"dnsName,omitempty"`
}

// NetworkRef names the network the daemon is (or was last) joined to.
type NetworkRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Gateway describes the tunnel to the hub.
type Gateway struct {
	Endpoint      string     `json:"endpoint"`
	LastHandshake *time.Time `json:"lastHandshake,omitempty"`
	RxBytes       int64      `json:"rxBytes"`
	TxBytes       int64      `json:"txBytes"`
}

// Network is a joinable network (GET /v1/networks).
type Network struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color,omitempty"`
}

// Service is a policy service: protocol any/icmp, or tcp/udp with a port spec like "22", "80,443", "8000-8100".
type Service struct {
	Protocol string `json:"protocol"`
	Ports    string `json:"ports,omitempty"`
}

// Resource is something this device may reach (GET /v1/resources = GET /api/v1/me/resources).
type Resource struct {
	Name     string    `json:"name"`
	DNSName  string    `json:"dnsName,omitempty"`
	Address  string    `json:"address"`
	CIDR     string    `json:"cidr,omitempty"`
	Services []Service `json:"services"`
	Via      string    `json:"via,omitempty"` // peer | route
}

// DeviceSessionRequest is the body of POST /v1/device/session.
type DeviceSessionRequest struct {
	ServerURL    string `json:"serverUrl"`
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	NetworkID    string `json:"networkId,omitempty"`
}

// RouteAllRequest is the body of POST /v1/route-all.
type RouteAllRequest struct {
	Enabled bool `json:"enabled"`
	// ExitProfile selects the way out: an exit profile id, "" for the gateway's uplink; nil keeps it.
	ExitProfile *string `json:"exitProfile,omitempty"`
}

type upRequest struct {
	NetworkID string `json:"networkId,omitempty"`
}

type itemsResponse[T any] struct {
	Items []T `json:"items"`
}
