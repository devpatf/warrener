// Package state persists the daemon state (/var/lib/warrener/state.json, 0600):
// the locally generated WireGuard private key, agent/OAuth tokens and the last
// applied map, so tunnels survive restarts and server outages.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/devpatf/warrener/go/internal/config"
	"github.com/devpatf/warrener/go/pkg/netmap"
	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

// State is the persisted daemon state.
type State struct {
	Mode       string `json:"mode,omitempty"` // device | machine | gateway
	ServerURL  string `json:"serverUrl,omitempty"`
	PrivateKey string `json:"privateKey"`

	// Enrollment / session
	PeerID      string     `json:"peerId,omitempty"`
	GatewayID   string     `json:"gatewayId,omitempty"`
	AgentToken  string     `json:"agentToken,omitempty"` // wpt_ / wgt_
	NetworkID   string     `json:"networkId,omitempty"`
	NetworkName string     `json:"networkName,omitempty"`
	Name        string     `json:"name,omitempty"`
	IPv4        string     `json:"ipv4,omitempty"`
	IPv6        string     `json:"ipv6,omitempty"`
	ExpiresAt   *time.Time `json:"expiresAt,omitempty"`
	// SessionStartedAt is when the current device session was created or last renewed; with
	// ExpiresAt it gives the session lifetime the daemon uses to schedule the renewal.
	SessionStartedAt *time.Time `json:"sessionStartedAt,omitempty"`

	// Device mode: the user's OAuth tokens handed over by the CLI/desktop.
	OAuthClientID string             `json:"oauthClientId,omitempty"`
	OAuth         *oauthclient.Token `json:"oauth,omitempty"`

	// Subnet router
	AdvertiseRoutes []string `json:"advertiseRoutes,omitempty"`
	RouteMode       string   `json:"routeMode,omitempty"`

	// Gateway enrollment parameters
	Endpoint   string `json:"endpoint,omitempty"`
	ListenPort int    `json:"listenPort,omitempty"`

	// Down is true after `wrn down`: keep the session, don't connect.
	Down bool `json:"down,omitempty"`
	// Expired marks a device session that ended (needs a new login).
	Expired bool `json:"expired,omitempty"`
	// RouteAll: the user wants all traffic through the tunnel (used while the map allows it).
	RouteAll bool `json:"routeAll,omitempty"`
	// ExitProfile is the way out while routing all traffic ("" = the gateway's uplink).
	ExitProfile string `json:"exitProfile,omitempty"`

	// Exit node (machines, Linux): offer this host's uplink; ExitEgress is the only interface it may use.
	AdvertiseExit bool   `json:"advertiseExit,omitempty"`
	ExitEgress    string `json:"exitEgress,omitempty"`

	LastMap *netmap.Envelope `json:"lastMap,omitempty"`
}

// Store loads and saves the state file.
type Store struct {
	mu   sync.Mutex
	path string
}

// NewStore returns a store for dir/state.json.
func NewStore(dir string) *Store {
	return &Store{path: filepath.Join(dir, config.StateFileName)}
}

// Path returns the state file path.
func (s *Store) Path() string { return s.path }

// Load reads the state, creating a fresh one (with a new private key) if
// absent.
func (s *Store) Load() (*State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := SecureDir(filepath.Dir(s.path)); err != nil {
		return nil, fmt.Errorf("secure state directory: %w", err)
	}
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		st := &State{}
		if err := st.EnsureKey(); err != nil {
			return nil, err
		}
		return st, s.saveLocked(st)
	}
	if err != nil {
		return nil, err
	}
	var st State
	if err := json.Unmarshal(b, &st); err != nil {
		return nil, fmt.Errorf("parse %s: %w", s.path, err)
	}
	if st.PrivateKey == "" {
		if err := st.EnsureKey(); err != nil {
			return nil, err
		}
		return &st, s.saveLocked(&st)
	}
	return &st, nil
}

// Save writes st atomically with mode 0600.
func (s *Store) Save(st *State) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked(st)
}

func (s *Store) saveLocked(st *State) error {
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(s.path, b, 0o600, 0o700)
}

// EnsureKey generates a private key if none is set.
func (st *State) EnsureKey() error {
	if st.PrivateKey != "" {
		return nil
	}
	k, err := wgtypes.GeneratePrivateKey()
	if err != nil {
		return err
	}
	st.PrivateKey = k.String()
	return nil
}

// Key returns the parsed private key.
func (st *State) Key() (wgtypes.Key, error) {
	return wgtypes.ParseKey(st.PrivateKey)
}

// PublicKey returns the base64 public key.
func (st *State) PublicKey() string {
	k, err := st.Key()
	if err != nil {
		return ""
	}
	return k.PublicKey().String()
}

// ClearSession forgets server identity and tokens but keeps the key.
func (st *State) ClearSession() {
	key := st.PrivateKey
	*st = State{PrivateKey: key}
}
