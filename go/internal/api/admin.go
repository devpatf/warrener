package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// Resource shapes of the admin API (docs/contracts.md §1). Only the fields the
// CLI uses are typed; --json output passes the server response through.

// List is the generic list envelope.
type List[T any] struct {
	Items []T `json:"items"`
	Total int `json:"total"`
}

type Network struct {
	ID                      string   `json:"id"`
	Name                    string   `json:"name"`
	Slug                    string   `json:"slug"`
	Description             string   `json:"description,omitempty"`
	IPv4CIDR                string   `json:"ipv4Cidr"`
	IPv6CIDR                string   `json:"ipv6Cidr"`
	DNSZone                 string   `json:"dnsZone"`
	MTU                     int      `json:"mtu"`
	DeviceSessionTTLSeconds int      `json:"deviceSessionTtlSeconds"`
	Color                   string   `json:"color"`
	DeviceGroupIDs          []string `json:"deviceGroupIds"`
	GatewayIPv4             string   `json:"gatewayIpv4"`
	GatewayIPv6             string   `json:"gatewayIpv6"`
	PeerCount               int      `json:"peerCount"`
	OnlineCount             int      `json:"onlineCount"`
	CreatedAt               string   `json:"createdAt"`
}

type Peer struct {
	ID              string   `json:"id"`
	Kind            string   `json:"kind"`
	NetworkID       string   `json:"networkId"`
	SegmentID       string   `json:"segmentId"`
	Name            string   `json:"name"`
	Hostname        string   `json:"hostname"`
	PublicKey       string   `json:"publicKey"`
	IPv4            string   `json:"ipv4"`
	IPv6            string   `json:"ipv6"`
	Tags            []string `json:"tags"`
	UserDisplayName string   `json:"userDisplayName,omitempty"`
	OS              string   `json:"os,omitempty"`
	Version         string   `json:"version,omitempty"`
	Status          string   `json:"status"`
	Online          bool     `json:"online"`
	ExpiresAt       *string  `json:"expiresAt,omitempty"`
	LastHandshakeAt *string  `json:"lastHandshakeAt,omitempty"`
	Endpoint        string   `json:"endpoint,omitempty"`
	RxBytes         int64    `json:"rxBytes"`
	TxBytes         int64    `json:"txBytes"`
	DNSName         string   `json:"dnsName"`
	CreatedAt       string   `json:"createdAt"`
}

type EnrollmentKey struct {
	ID        string   `json:"id"`
	Kind      string   `json:"kind"`
	Name      string   `json:"name"`
	Prefix    string   `json:"prefix"`
	NetworkID string   `json:"networkId,omitempty"`
	SegmentID string   `json:"segmentId,omitempty"`
	Reusable  bool     `json:"reusable"`
	MaxUses   *int     `json:"maxUses,omitempty"`
	Uses      int      `json:"uses"`
	Tags      []string `json:"tags"`
	Ephemeral bool     `json:"ephemeral"`
	ExpiresAt *string  `json:"expiresAt,omitempty"`
	RevokedAt *string  `json:"revokedAt,omitempty"`
	CreatedAt string   `json:"createdAt"`
	Token     string   `json:"token,omitempty"`
}

type AdminRoute struct {
	ID          string `json:"id"`
	PeerID      string `json:"peerId"`
	PeerName    string `json:"peerName"`
	NetworkID   string `json:"networkId"`
	CIDR        string `json:"cidr"`
	Mode        string `json:"mode"`
	Status      string `json:"status"`
	Description string `json:"description,omitempty"`
	CreatedAt   string `json:"createdAt"`
}

type Selector struct {
	Type  string `json:"type" yaml:"type"`
	ID    string `json:"id,omitempty" yaml:"id,omitempty"`
	Value string `json:"value,omitempty" yaml:"value,omitempty"`
	// Via: an internet destination reached through this exit node (contracts §1).
	Via string `json:"via,omitempty" yaml:"via,omitempty"`
}

// ExitNode is an item of GET /exit-nodes.
type ExitNode struct {
	ID       string `json:"id"`
	PeerID   string `json:"peerId"`
	PeerName string `json:"peerName"`
	Status   string `json:"status"`
	Slot     int    `json:"slot"`
	Egress   string `json:"egress,omitempty"`
}

type Service struct {
	Protocol string `json:"protocol" yaml:"protocol"`
	Ports    string `json:"ports,omitempty" yaml:"ports,omitempty"`
}

type Policy struct {
	ID           string     `json:"id,omitempty"`
	Name         string     `json:"name"`
	Description  string     `json:"description,omitempty"`
	Enabled      bool       `json:"enabled"`
	Sources      []Selector `json:"sources"`
	Destinations []Selector `json:"destinations"`
	Services     []Service  `json:"services"`
	Hits         *int64     `json:"hits,omitempty"`
}

// PolicyInput is one policy of PUT /policies.
type PolicyInput struct {
	Name         string     `json:"name"`
	Description  string     `json:"description,omitempty"`
	Enabled      bool       `json:"enabled"`
	Sources      []Selector `json:"sources"`
	Destinations []Selector `json:"destinations"`
	Services     []Service  `json:"services"`
}

// PolicyApplyResult lists the affected policy names.
type PolicyApplyResult struct {
	Created []string `json:"created"`
	Updated []string `json:"updated"`
	Deleted []string `json:"deleted"`
}

type PolicyTestResult struct {
	Allowed bool `json:"allowed"`
	Matched []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"matched"`
	Reason string `json:"reason,omitempty"`
	Path   struct {
		From    struct{ Label, Address string } `json:"from"`
		Gateway struct{ Label string }          `json:"gateway"`
		To      struct{ Label, Address string } `json:"to"`
	} `json:"path"`
}

type User struct {
	ID          string   `json:"id"`
	Email       string   `json:"email"`
	DisplayName string   `json:"displayName"`
	Role        string   `json:"role"`
	Source      string   `json:"source"`
	Status      string   `json:"status"`
	TOTPEnabled bool     `json:"totpEnabled"`
	GroupIDs    []string `json:"groupIds"`
	CreatedAt   string   `json:"createdAt"`
	LastLoginAt *string  `json:"lastLoginAt,omitempty"`
}

type Group struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Source      string `json:"source"`
	MemberCount int    `json:"memberCount"`
	CreatedAt   string `json:"createdAt"`
}

type Segment struct {
	ID        string `json:"id"`
	NetworkID string `json:"networkId"`
	Name      string `json:"name"`
	IPv4CIDR  string `json:"ipv4Cidr"`
	IPv6CIDR  string `json:"ipv6Cidr"`
	Purpose   string `json:"purpose"`
}

type Me struct {
	User User `json:"user"`
}

// Admin wraps the /api/v1 client.
type Admin struct{ *Client }

// NewAdmin returns an admin API client.
func NewAdmin(serverURL string, ts TokenSource) *Admin {
	return &Admin{New(serverURL, "/api/v1", ts)}
}

// Get fetches path into out and also returns the raw body.
func (a *Admin) Get(ctx context.Context, path string, out any) (json.RawMessage, error) {
	var raw json.RawMessage
	if _, err := a.Do(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return nil, err
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return raw, err
		}
	}
	return raw, nil
}

// Send performs a write and returns the raw body (decoded into out if set).
func (a *Admin) Send(ctx context.Context, method, path string, in, out any) (json.RawMessage, error) {
	var raw json.RawMessage
	if _, err := a.Do(ctx, method, path, in, &raw); err != nil {
		return nil, err
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return raw, err
		}
	}
	return raw, nil
}

// ListAll pages through a list endpoint (limit 500).
func ListAll[T any](ctx context.Context, a *Admin, path string) ([]T, error) {
	var all []T
	sep := "?"
	for i := 0; i < len(path); i++ {
		if path[i] == '?' {
			sep = "&"
		}
	}
	for offset := 0; ; {
		var l List[T]
		if _, err := a.Get(ctx, path+sep+"limit=500&offset="+itoa(offset), &l); err != nil {
			// Some list endpoints don't accept paging parameters (400 with
			// forbidNonWhitelisted): fall back to one unpaged request.
			if offset == 0 && StatusOf(err) == 400 && strings.Contains(err.Error(), "limit") {
				if _, err := a.Get(ctx, path, &l); err != nil {
					return nil, err
				}
				return l.Items, nil
			}
			return nil, err
		}
		all = append(all, l.Items...)
		offset += len(l.Items)
		if len(l.Items) == 0 || offset >= l.Total {
			return all, nil
		}
	}
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

// ParseDuration accepts Go durations plus "7d" style days.
func ParseDuration(s string) (time.Duration, error) {
	if n := len(s); n > 1 && s[n-1] == 'd' {
		var days int
		if err := json.Unmarshal([]byte(s[:n-1]), &days); err == nil {
			return time.Duration(days) * 24 * time.Hour, nil
		}
	}
	return time.ParseDuration(s)
}
