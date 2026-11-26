// Package router implements forwarding (gateway and subnet router) and the
// subnet router's masquerade table `inet warrener_router`.
package router

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/devpatf/warrener/go/internal/nft"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

// Forwarding sysctl keys.
const (
	IPv4Forward = "net.ipv4.ip_forward"
	IPv6Forward = "net.ipv6.conf.all.forwarding"
)

// Sysctl reads and writes kernel parameters.
type Sysctl interface {
	Get(key string) (string, error)
	Set(key, value string) error
}

// ProcSysctl uses /proc/sys.
type ProcSysctl struct{ Root string }

func (p ProcSysctl) path(key string) string {
	root := p.Root
	if root == "" {
		root = "/proc/sys"
	}
	return filepath.Join(root, strings.ReplaceAll(key, ".", "/"))
}

// Get implements Sysctl.
func (p ProcSysctl) Get(key string) (string, error) {
	b, err := os.ReadFile(p.path(key))
	return strings.TrimSpace(string(b)), err
}

// Set implements Sysctl.
func (p ProcSysctl) Set(key, value string) error {
	return os.WriteFile(p.path(key), []byte(value+"\n"), 0o644)
}

// Forwarding enables IP forwarding (only writing when needed, so it also
// works with read-only /proc/sys when the value was preset, e.g. by
// docker `sysctls:`) and restores the previous values on Restore.
type Forwarding struct {
	Sys Sysctl
	// KeepIf, when it returns true, makes Restore leave the sysctls on: another wrn instance on this
	// host still forwards (Enable only records values it changed, so the last instance cannot know).
	KeepIf func() bool

	mu   sync.Mutex
	prev map[string]string
}

// Enable sets both forwarding sysctls to 1.
func (f *Forwarding) Enable(v4, v6 bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.prev == nil {
		f.prev = map[string]string{}
	}
	var keys []string
	if v4 {
		keys = append(keys, IPv4Forward)
	}
	if v6 {
		keys = append(keys, IPv6Forward)
	}
	for _, k := range keys {
		cur, err := f.Sys.Get(k)
		if err != nil {
			if k == IPv6Forward && errors.Is(err, os.ErrNotExist) {
				continue // kernel without IPv6 (ipv6.disable=1): nothing to forward
			}
			return fmt.Errorf("read %s: %w", k, err)
		}
		if cur == "1" {
			continue
		}
		if err := f.Sys.Set(k, "1"); err != nil {
			return fmt.Errorf("set %s=1: %w", k, err)
		}
		if _, ok := f.prev[k]; !ok {
			f.prev[k] = cur
		}
	}
	return nil
}

// Restore puts back values changed by Enable.
func (f *Forwarding) Restore() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.prev) > 0 && f.KeepIf != nil && f.KeepIf() {
		clear(f.prev) // another instance relies on forwarding: leave it on
		return nil
	}
	var firstErr error
	for k, v := range f.prev {
		if err := f.Sys.Set(k, v); err != nil && firstErr == nil {
			firstErr = err
		}
		delete(f.prev, k)
	}
	return firstErr
}

// Router applies the approved advertised routes of a PeerMap.
type Router struct {
	NFT   nft.Runner
	Fwd   *Forwarding
	Table string // nftables table, default nft.RouterTable

	mu      sync.Mutex
	applied string // last applied nft script
}

// Approved extracts the approved routes from a PeerMap.
func Approved(m *netmap.PeerMap) []nft.RouterRoute {
	if m.Routes == nil {
		return nil
	}
	var out []nft.RouterRoute
	for _, r := range m.Routes.Advertise {
		if r.Status != "approved" {
			continue
		}
		p, err := netip.ParsePrefix(r.CIDR)
		if err != nil {
			continue
		}
		mode := r.Mode
		if mode == "" {
			mode = netmap.ModeMasquerade
		}
		out = append(out, nft.RouterRoute{CIDR: p.Masked(), Mode: mode})
	}
	return out
}

// Apply configures forwarding and NAT for routes on iface.
func (r *Router) Apply(ctx context.Context, iface string, routes []nft.RouterRoute) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(routes) > 0 {
		var v4, v6 bool
		for _, rt := range routes {
			if rt.CIDR.Addr().Is4() {
				v4 = true
			} else {
				v6 = true
			}
		}
		if err := r.Fwd.Enable(v4, v6); err != nil {
			return err
		}
	}
	script := nft.RenderRouterTable(r.table(), iface, routes)
	if len(routes) == 0 && r.applied == "" {
		return nil // never configured: don't require nft on plain devices
	}
	if script == r.applied {
		return nil
	}
	if err := r.NFT.Apply(ctx, script); err != nil {
		return err
	}
	r.applied = script
	if len(routes) == 0 {
		_ = r.Fwd.Restore()
	}
	return nil
}

// Teardown removes the NAT table and restores forwarding.
func (r *Router) Teardown(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == "" {
		return r.Fwd.Restore()
	}
	err := r.NFT.Apply(ctx, nft.RenderDelete(r.table()))
	r.applied = ""
	if e := r.Fwd.Restore(); err == nil {
		err = e
	}
	return err
}

func (r *Router) table() string {
	if r.Table == "" {
		return nft.RouterTable
	}
	return r.Table
}
