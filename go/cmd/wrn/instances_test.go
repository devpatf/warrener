package main

import (
	"io"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devpatf/warrener/go/internal/config"
	"github.com/devpatf/warrener/go/internal/instance"
)

func TestInstanceFlagSelectsSocketAndCredentials(t *testing.T) {
	t.Setenv("WARRENER_SOCKET", "")
	t.Setenv("WARRENER_CREDENTIALS", "")
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	defer func() { g = globals{} }()
	root := newRoot()
	root.SetArgs([]string{"--instance", "work", "version"})
	root.SetOut(io.Discard)
	if err := root.Execute(); err != nil {
		t.Fatal(err)
	}
	if g.socket != "/run/warrener-work/wrn.sock" || g.inst.Interface() != "wrn-work" {
		t.Fatalf("socket=%s iface=%s", g.socket, g.inst.Interface())
	}
	p, _ := config.CredentialsPath()
	if filepath.Base(p) != "credentials-work.json" {
		t.Fatalf("credentials = %s", p)
	}
	g = globals{}
	root = newRoot()
	root.SetArgs([]string{"--instance", "Bad_Name", "version"})
	if err := root.Execute(); err == nil || !strings.Contains(err.Error(), "invalid instance name") {
		t.Fatalf("bad name: %v", err)
	}
	config.SetInstance(instance.Instance{})
}
