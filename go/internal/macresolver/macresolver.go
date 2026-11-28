// Package macresolver configures split DNS on macOS with per-domain resolver files: /etc/resolver/<zone> sends
// every name below <zone> to the listed nameservers (resolver(5)); everything else keeps the system's DNS. It is the
// macOS counterpart of internal/resolved (systemd-resolved) and internal/nrpt (Windows). Files carry a marker
// line, so a daemon only ever removes its own (also after a crash). macOS picks up changes by itself.
package macresolver

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/devpatf/warrener/go/internal/resolved"
)

// DefaultDir is where macOS reads per-domain resolver configurations.
const DefaultDir = "/etc/resolver"

// Manager applies split DNS idempotently (same method set as resolved.Manager).
type Manager struct {
	Dir string
	// Flush drops cached answers after a change (dscacheutil + mDNSResponder); nil in tests.
	Flush func()

	mu      sync.Mutex
	applied map[string]resolved.Config
}

// NewManager writes /etc/resolver.
func NewManager(flush func()) *Manager {
	return &Manager{Dir: DefaultDir, Flush: flush, applied: map[string]resolved.Config{}}
}

func marker(iface string) string { return "# managed by Warrener (" + iface + ")" }

// Files returns the resolver files for cfg: zone file name → content.
func Files(iface string, cfg resolved.Config) map[string]string {
	if len(cfg.Servers) == 0 {
		return nil
	}
	var b strings.Builder
	b.WriteString(marker(iface) + "\n")
	for _, s := range cfg.Servers {
		b.WriteString("nameserver " + s + "\n")
	}
	content := b.String()
	out := map[string]string{}
	for _, d := range cfg.Domains {
		d = strings.ToLower(strings.Trim(strings.TrimPrefix(strings.TrimSpace(d), "~"), "."))
		if d == "" || strings.ContainsAny(d, `/\`) || d == ".." {
			continue
		}
		out[d] = content
	}
	return out
}

// Apply points cfg.Domains of iface at cfg.Servers.
func (m *Manager) Apply(_ context.Context, iface string, cfg resolved.Config) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.applied == nil {
		m.applied = map[string]resolved.Config{}
	}
	if prev, ok := m.applied[iface]; ok && prev.Equal(cfg) {
		return nil
	}
	want := Files(iface, cfg)
	if err := os.MkdirAll(m.Dir, 0o755); err != nil {
		return err
	}
	var errs []error
	changed := false
	// Remove our files that are no longer wanted (and never touch foreign ones).
	for _, name := range m.ours(iface) {
		if _, keep := want[name]; !keep {
			if err := os.Remove(filepath.Join(m.Dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
				errs = append(errs, err)
			}
			changed = true
		}
	}
	names := make([]string, 0, len(want))
	for n := range want {
		names = append(names, n)
	}
	slices.Sort(names)
	for _, name := range names {
		p := filepath.Join(m.Dir, name)
		if cur, err := os.ReadFile(p); err == nil {
			if string(cur) == want[name] {
				continue
			}
			if !strings.HasPrefix(string(cur), "# managed by Warrener (") {
				errs = append(errs, fmt.Errorf("%s exists and is not managed by Warrener; leaving it alone", p))
				continue
			}
		}
		if err := os.WriteFile(p, []byte(want[name]), 0o644); err != nil {
			errs = append(errs, err)
			continue
		}
		changed = true
	}
	if changed && m.Flush != nil {
		m.Flush()
	}
	if err := errors.Join(errs...); err != nil {
		return err
	}
	m.applied[iface] = cfg
	return nil
}

// Revert removes every resolver file of iface (also ones a crashed daemon left behind).
func (m *Manager) Revert(_ context.Context, iface string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.applied, iface)
	var errs []error
	n := 0
	for _, name := range m.ours(iface) {
		if err := os.Remove(filepath.Join(m.Dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
			continue
		}
		n++
	}
	if n > 0 && m.Flush != nil {
		m.Flush()
	}
	return errors.Join(errs...)
}

// ours lists the files in Dir that carry iface's marker.
func (m *Manager) ours(iface string) []string {
	entries, err := os.ReadDir(m.Dir)
	if err != nil {
		return nil
	}
	mark := marker(iface)
	var out []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(m.Dir, e.Name()))
		if err == nil && strings.HasPrefix(string(b), mark+"\n") {
			out = append(out, e.Name())
		}
	}
	return out
}
