package macresolver

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/devpatf/warrener/go/internal/resolved"
)

func TestApplyAndRevert(t *testing.T) {
	dir := t.TempDir()
	flushes := 0
	m := &Manager{Dir: dir, Flush: func() { flushes++ }}
	ctx := context.Background()
	// A resolver file the user made by hand must survive.
	foreign := filepath.Join(dir, "corp.example")
	if err := os.WriteFile(foreign, []byte("nameserver 192.0.2.53\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := resolved.Config{Servers: []string{"10.42.42.1", "fd42::1"}, Domains: []string{"~Home.Warrener.Internal.", "lab.example"}}
	if err := m.Apply(ctx, "wrn0", cfg); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "home.warrener.internal"))
	if err != nil {
		t.Fatal(err)
	}
	want := "# managed by Warrener (wrn0)\nnameserver 10.42.42.1\nnameserver fd42::1\n"
	if string(b) != want {
		t.Fatalf("file:\n%s", b)
	}
	if _, err := os.Stat(filepath.Join(dir, "lab.example")); err != nil {
		t.Fatal(err)
	}
	if flushes != 1 {
		t.Fatalf("flushes %d", flushes)
	}
	if err := m.Apply(ctx, "wrn0", cfg); err != nil || flushes != 1 {
		t.Fatalf("idempotent apply: %v, flushes %d", err, flushes)
	}

	// Another instance's files are not ours.
	if err := m.Apply(ctx, "wrn-work", resolved.Config{Servers: []string{"10.43.0.1"}, Domains: []string{"work.example"}}); err != nil {
		t.Fatal(err)
	}
	// A zone dropped from the map is removed.
	if err := m.Apply(ctx, "wrn0", resolved.Config{Servers: cfg.Servers, Domains: []string{"home.warrener.internal"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "lab.example")); !os.IsNotExist(err) {
		t.Fatal("stale zone kept")
	}
	// A zone file somebody else owns is never overwritten.
	if err := m.Apply(ctx, "wrn0", resolved.Config{Servers: cfg.Servers, Domains: []string{"corp.example"}}); err == nil {
		t.Fatal("foreign file overwritten")
	}

	if err := (&Manager{Dir: dir}).Revert(ctx, "wrn0"); err != nil { // fresh manager: crash recovery
		t.Fatal(err)
	}
	left, _ := os.ReadDir(dir)
	var names []string
	for _, e := range left {
		names = append(names, e.Name())
	}
	if len(names) != 2 || names[0] != "corp.example" || names[1] != "work.example" {
		t.Fatalf("left after revert: %v", names)
	}
}

func TestFilesRejectsOddNames(t *testing.T) {
	f := Files("wrn0", resolved.Config{Servers: []string{"10.42.42.1"}, Domains: []string{"../etc", "a/b", "", "ok.example"}})
	if len(f) != 1 || f["ok.example"] == "" {
		t.Fatalf("%v", f)
	}
	if Files("wrn0", resolved.Config{Domains: []string{"x.example"}}) != nil {
		t.Fatal("files without servers")
	}
}
