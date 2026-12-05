// Package resolved configures split DNS for the WireGuard interface through
// systemd-resolved (resolvectl). Without resolved it only warns;
// /etc/resolv.conf is never modified.
package resolved

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Runner executes resolvectl (fake in tests).
type Runner interface {
	Run(ctx context.Context, args ...string) error
}

// ExecRunner runs the resolvectl binary.
type ExecRunner struct{}

// Run implements Runner.
func (ExecRunner) Run(ctx context.Context, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "resolvectl", args...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("resolvectl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(out.String()))
	}
	return nil
}

// ErrUnavailable means systemd-resolved is not running.
var ErrUnavailable = errors.New("systemd-resolved not available; split DNS not configured")

// Available reports whether systemd-resolved can be used.
func Available() bool {
	if _, err := exec.LookPath("resolvectl"); err != nil {
		return false
	}
	_, err := os.Stat("/run/systemd/resolve")
	return err == nil
}

// Config is the desired split-DNS setup of a link.
type Config struct {
	Servers []string
	Domains []string // routing domains, "~" prefix added automatically
	// Default sends every name to Servers, not just Domains (the tunnel carries all traffic).
	Default bool
}

// Equal compares configs.
func (c Config) Equal(o Config) bool {
	return strings.Join(c.Servers, ",") == strings.Join(o.Servers, ",") &&
		strings.Join(c.Domains, ",") == strings.Join(o.Domains, ",") && c.Default == o.Default
}

// Manager applies split DNS idempotently.
type Manager struct {
	Runner    Runner
	Available func() bool
	applied   map[string]Config
}

// NewManager returns a manager using resolvectl.
func NewManager() *Manager {
	return &Manager{Runner: ExecRunner{}, Available: Available, applied: map[string]Config{}}
}

// Apply sets DNS servers and routing domains on iface.
func (m *Manager) Apply(ctx context.Context, iface string, cfg Config) error {
	if len(cfg.Servers) == 0 {
		return m.Revert(ctx, iface)
	}
	if prev, ok := m.applied[iface]; ok && prev.Equal(cfg) {
		return nil
	}
	if !m.Available() {
		return ErrUnavailable
	}
	if err := m.Runner.Run(ctx, append([]string{"dns", iface}, cfg.Servers...)...); err != nil {
		return err
	}
	doms := make([]string, 0, len(cfg.Domains))
	for _, d := range cfg.Domains {
		d = strings.TrimSuffix(strings.TrimPrefix(d, "~"), ".")
		if d != "" {
			doms = append(doms, "~"+d)
		}
	}
	if cfg.Default {
		doms = append(doms, "~.") // every name, ahead of the other links' DNS
	}
	if len(doms) > 0 {
		if err := m.Runner.Run(ctx, append([]string{"domain", iface}, doms...)...); err != nil {
			return err
		}
	}
	// Split tunnel: never become the default route for DNS, only the routing domains. Full tunnel: be it.
	if cfg.Default {
		if err := m.Runner.Run(ctx, "default-route", iface, "true"); err != nil {
			return err
		}
	} else {
		_ = m.Runner.Run(ctx, "default-route", iface, "false")
	}
	m.applied[iface] = cfg
	return nil
}

// Revert drops the per-link configuration.
func (m *Manager) Revert(ctx context.Context, iface string) error {
	if _, ok := m.applied[iface]; !ok {
		return nil
	}
	delete(m.applied, iface)
	if !m.Available() {
		return nil
	}
	return m.Runner.Run(ctx, "revert", iface)
}
