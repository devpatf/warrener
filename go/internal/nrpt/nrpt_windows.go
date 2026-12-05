//go:build windows

package nrpt

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/devpatf/warrener/go/internal/resolved"
)

// Where the DNS Client service reads NRPT rules. Rules distributed by group policy (gpKey) take
// precedence: while any exist, Windows ignores the local ones, so ours are written there as well.
const (
	localKey = `SYSTEM\CurrentControlSet\Services\Dnscache\Parameters\DnsPolicyConfig`
	gpKey    = `SOFTWARE\Policies\Microsoft\Windows NT\DNSClient\DnsPolicyConfig`
)

var (
	dnsapi                    = windows.NewLazySystemDLL("dnsapi.dll")
	procDnsFlushResolverCache = dnsapi.NewProc("DnsFlushResolverCache")
	userenv                   = windows.NewLazySystemDLL("userenv.dll")
	procRefreshPolicyEx       = userenv.NewProc("RefreshPolicyEx")
)

// Manager applies split DNS idempotently (same method set as resolved.Manager).
type Manager struct {
	Log *slog.Logger

	mu      sync.Mutex
	applied map[string][]Rule
}

// NewManager returns a manager writing the machine's NRPT.
func NewManager(log *slog.Logger) *Manager {
	if log == nil {
		log = slog.Default()
	}
	return &Manager{Log: log, applied: map[string][]Rule{}}
}

// Apply points cfg.Domains of iface at cfg.Servers.
func (m *Manager) Apply(_ context.Context, iface string, cfg resolved.Config) error {
	rules := Rules(iface, cfg.Servers, cfg.Domains, cfg.Default)
	if len(rules) == 0 {
		return m.Revert(context.Background(), iface)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if prev, ok := m.applied[iface]; ok && sameRules(prev, rules) {
		return nil
	}
	gp := groupPolicyRulesPresent()
	var errs []error
	for _, base := range []string{localKey, gpKey} {
		if _, err := removeTagged(base, Comment(iface)); err != nil {
			errs = append(errs, err)
		}
		if base == gpKey && !gp {
			continue
		}
		for _, r := range rules {
			if err := writeRule(base, r); err != nil {
				errs = append(errs, fmt.Errorf("write NRPT rule: %w", err))
			}
		}
	}
	if gp {
		m.Log.Info("group policy NRPT rules present; Warrener's split DNS rules are added to them")
		refreshPolicy()
	}
	flushResolverCache()
	if err := errors.Join(errs...); err != nil {
		return err
	}
	m.applied[iface] = rules
	return nil
}

// Revert removes every rule of iface (also ones a crashed daemon left behind).
func (m *Manager) Revert(_ context.Context, iface string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.applied, iface)
	var errs []error
	removed := 0
	for _, base := range []string{localKey, gpKey} {
		n, err := removeTagged(base, Comment(iface))
		if err != nil {
			errs = append(errs, err)
		}
		if n > 0 && base == gpKey {
			refreshPolicy()
		}
		removed += n
	}
	if removed > 0 {
		flushResolverCache()
	}
	return errors.Join(errs...)
}

func sameRules(a, b []Rule) bool {
	return slices.EqualFunc(a, b, func(x, y Rule) bool {
		return x.Key == y.Key && slices.Equal(x.Names, y.Names) && slices.Equal(x.Servers, y.Servers)
	})
}

// removeTagged deletes the subkeys of base whose Comment is comment. A missing base is no error.
func removeTagged(base, comment string) (int, error) {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, base, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer k.Close()
	names, err := k.ReadSubKeyNames(-1)
	if err != nil {
		return 0, err
	}
	n := 0
	var errs []error
	for _, name := range names {
		if ruleComment(base, name) != comment {
			continue
		}
		if err := registry.DeleteKey(k, name); err != nil && !errors.Is(err, registry.ErrNotExist) {
			errs = append(errs, fmt.Errorf("delete NRPT rule %s: %w", name, err))
			continue
		}
		n++
	}
	return n, errors.Join(errs...)
}

func ruleComment(base, name string) string {
	r, err := registry.OpenKey(registry.LOCAL_MACHINE, base+`\`+name, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer r.Close()
	c, _, _ := r.GetStringValue("Comment")
	return c
}

// groupPolicyRulesPresent reports whether group policy distributes NRPT rules of its own.
func groupPolicyRulesPresent() bool {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, gpKey, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer k.Close()
	names, err := k.ReadSubKeyNames(-1)
	if err != nil {
		return false
	}
	for _, n := range names {
		if !strings.HasPrefix(ruleComment(gpKey, n), "Warrener ") {
			return true
		}
	}
	return false
}

func writeRule(base string, r Rule) error {
	k, _, err := registry.CreateKey(registry.LOCAL_MACHINE, base+`\`+r.Key, registry.ALL_ACCESS)
	if err != nil {
		return err
	}
	defer k.Close()
	return errors.Join(
		k.SetDWordValue("Version", 2),
		k.SetStringsValue("Name", r.Names),
		k.SetStringValue("GenericDNSServers", strings.Join(r.Servers, ";")),
		k.SetDWordValue("ConfigOptions", 0x8), // use GenericDNSServers
		k.SetStringValue("IPSECCARestriction", ""),
		k.SetStringValue("Comment", r.Comment),
		k.SetStringValue("DisplayName", "Warrener"),
	)
}

// flushResolverCache drops cached answers (also negative ones) so the new rules apply at once.
func flushResolverCache() {
	if procDnsFlushResolverCache.Find() == nil {
		_, _, _ = procDnsFlushResolverCache.Call()
	}
}

// refreshPolicy makes the DNS Client re-read the group policy NRPT (RefreshPolicyEx(machine, RP_FORCE)).
func refreshPolicy() {
	if procRefreshPolicyEx.Find() == nil {
		_, _, _ = procRefreshPolicyEx.Call(1, 1)
	}
}
