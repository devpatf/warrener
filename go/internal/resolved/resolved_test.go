package resolved

import (
	"context"
	"strings"
	"testing"
)

type rec struct{ calls []string }

func (r *rec) Run(_ context.Context, args ...string) error {
	r.calls = append(r.calls, strings.Join(args, " "))
	return nil
}

func TestApply(t *testing.T) {
	r := &rec{}
	m := &Manager{Runner: r, Available: func() bool { return true }, applied: map[string]Config{}}
	cfg := Config{Servers: []string{"100.64.0.1", "fd3a::1"}, Domains: []string{"home.warrener.internal", "~lab.warrener.internal."}}
	if err := m.Apply(context.Background(), "wrn0", cfg); err != nil {
		t.Fatal(err)
	}
	want := []string{"dns wrn0 100.64.0.1 fd3a::1", "domain wrn0 ~home.warrener.internal ~lab.warrener.internal", "default-route wrn0 false"}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls = %q", r.calls)
	}
	r.calls = nil
	_ = m.Apply(context.Background(), "wrn0", cfg)
	if len(r.calls) != 0 {
		t.Errorf("not idempotent: %q", r.calls)
	}
	_ = m.Revert(context.Background(), "wrn0")
	if len(r.calls) != 1 || r.calls[0] != "revert wrn0" {
		t.Errorf("revert = %q", r.calls)
	}
}

func TestUnavailable(t *testing.T) {
	m := &Manager{Runner: &rec{}, Available: func() bool { return false }, applied: map[string]Config{}}
	if err := m.Apply(context.Background(), "wrn0", Config{Servers: []string{"100.64.0.1"}}); err != ErrUnavailable {
		t.Errorf("err = %v", err)
	}
}

func TestApplyDefaultRouteForFullTunnel(t *testing.T) {
	r := &rec{}
	m := &Manager{Runner: r, Available: func() bool { return true }, applied: map[string]Config{}}
	split := Config{Servers: []string{"100.64.0.1"}, Domains: []string{"home.warrener.internal"}}
	full := split
	full.Default = true
	if err := m.Apply(context.Background(), "wrn0", full); err != nil {
		t.Fatal(err)
	}
	want := []string{"dns wrn0 100.64.0.1", "domain wrn0 ~home.warrener.internal ~.", "default-route wrn0 true"}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls = %q", r.calls)
	}
	r.calls = nil
	if err := m.Apply(context.Background(), "wrn0", split); err != nil {
		t.Fatal(err)
	}
	want = []string{"dns wrn0 100.64.0.1", "domain wrn0 ~home.warrener.internal", "default-route wrn0 false"}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("back to split: calls = %q", r.calls)
	}
}
