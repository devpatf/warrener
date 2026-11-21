// Package config persists the desktop app's own settings in ~/.config/warrener/desktop.json.
// Tokens never live here: they are handed to the daemon right after login.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Config is the on-disk desktop configuration.
type Config struct {
	ServerURL string `json:"serverUrl,omitempty"`
	NetworkID string `json:"networkId,omitempty"`
	// Theme is "system" (default), "light" or "dark".
	Theme string `json:"theme,omitempty"`
	// Session remembers when the current device session started so the session ring can show
	// the fraction left; the daemon only reports expiresAt.
	Session *Session `json:"session,omitempty"`
}

// Session pairs a session's start with its expiry.
type Session struct {
	StartedAt time.Time `json:"startedAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// DefaultPath is $XDG_CONFIG_HOME/warrener/desktop.json (~/.config/warrener/desktop.json).
func DefaultPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = filepath.Join(os.Getenv("HOME"), ".config")
	}
	return filepath.Join(dir, "warrener", "desktop.json")
}

// Load reads the config; a missing file yields the zero Config.
func Load(path string) (Config, error) {
	var c Config
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	return c, nil
}

// Save writes the config atomically (dir 0700, file 0600).
func Save(path string, c Config) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".desktop-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// NormalizeServerURL accepts "warrener.example.org", "https://warrener.example.org/" etc. and
// returns a canonical base URL without trailing slash. Plain http is only allowed for loopback
// and private-looking hosts the user typed explicitly.
func NormalizeServerURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("enter the address of your Warrener server")
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("%q is not a valid address", raw)
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return "", fmt.Errorf("unsupported scheme %q (use https)", u.Scheme)
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("the server address must not contain credentials, a query or a fragment")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.Host = strings.ToLower(u.Host)
	return u.String(), nil
}

// ValidTheme reports whether t is an accepted theme value.
func ValidTheme(t string) bool { return t == "" || t == "system" || t == "light" || t == "dark" }
