// Package config holds file locations and the CLI admin credentials
// (~/.config/warrener/credentials.json, 0600) including automatic refresh.
package config

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

// Default paths of the daemon.
const (
	DefaultStateDir = "/var/lib/warrener"
	StateFileName   = "state.json"
)

// StateDir returns $WARRENER_STATE_DIR or the default.
func StateDir() string {
	if s := os.Getenv("WARRENER_STATE_DIR"); s != "" {
		return s
	}
	return DefaultStateDir
}

// Credentials is the CLI's own admin login.
type Credentials struct {
	ServerURL string             `json:"serverUrl"`
	ClientID  string             `json:"clientId"`
	Token     *oauthclient.Token `json:"token,omitempty"`
	UserEmail string             `json:"userEmail,omitempty"`
}

// credentialsFile is the admin login's file name; one per instance (SetInstance), so logging in to a
// second installation does not replace the first one's login.
var credentialsFile = "credentials.json"

// SetInstance selects the instance whose CLI credentials are used.
func SetInstance(in instance.Instance) { credentialsFile = in.CredentialsFile() }

// CredentialsPath returns the credentials file path.
func CredentialsPath() (string, error) {
	if p := os.Getenv("WARRENER_CREDENTIALS"); p != "" {
		return p, nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "warrener", credentialsFile), nil
}

// ErrNoCredentials means `wrn login` has not been run.
var ErrNoCredentials = errors.New("not logged in (run `wrn login --server URL` or set WARRENER_API_KEY)")

// LoadCredentials reads the credentials file.
func LoadCredentials() (*Credentials, error) {
	p, err := CredentialsPath()
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNoCredentials
	}
	if err != nil {
		return nil, err
	}
	var c Credentials
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("parse %s: %w", p, err)
	}
	return &c, nil
}

// Save writes the credentials atomically with mode 0600.
func (c *Credentials) Save() error {
	p, err := CredentialsPath()
	if err != nil {
		return err
	}
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(p, b, 0o600, 0o700)
}

// RemoveCredentials deletes the credentials file.
func RemoveCredentials() error {
	p, err := CredentialsPath()
	if err != nil {
		return err
	}
	err = os.Remove(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// WriteFileAtomic writes via a temp file + rename, creating the directory.
func WriteFileAtomic(path string, data []byte, mode, dirMode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(mode); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// NormalizeServerURL adds https:// if no scheme is given and trims slashes.
func NormalizeServerURL(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	return strings.TrimRight(s, "/")
}

// RefreshingSource is an api.TokenSource backed by the credentials file that
// refreshes the access token when it is about to expire and persists the
// rotated refresh token.
type RefreshingSource struct {
	mu    sync.Mutex
	creds *Credentials
	oauth *oauthclient.Client
	save  func(*Credentials) error
}

// NewRefreshingSource returns a token source for creds.
func NewRefreshingSource(creds *Credentials) *RefreshingSource {
	cid := creds.ClientID
	if cid == "" {
		cid = oauthclient.ClientCLI
	}
	return &RefreshingSource{creds: creds, oauth: oauthclient.New(creds.ServerURL, cid), save: (*Credentials).Save}
}

// Token implements api.TokenSource.
func (s *RefreshingSource) Token(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.creds.Token
	if t == nil {
		return "", ErrNoCredentials
	}
	if t.Valid() {
		return t.AccessToken, nil
	}
	if t.RefreshToken == "" {
		return "", fmt.Errorf("session expired: %w", ErrNoCredentials)
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	nt, err := s.oauth.Refresh(ctx, t.RefreshToken)
	if err != nil {
		if oauthclient.IsCode(err, "invalid_grant") {
			return "", fmt.Errorf("login expired, run `wrn login` again: %w", err)
		}
		return "", fmt.Errorf("refresh token: %w", err)
	}
	s.creds.Token = nt
	if err := s.save(s.creds); err != nil {
		return "", fmt.Errorf("save refreshed credentials: %w", err)
	}
	return nt.AccessToken, nil
}
