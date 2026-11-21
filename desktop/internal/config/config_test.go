package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLoadSaveRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "warrener", "desktop.json")
	c, err := Load(path)
	if err != nil || c.ServerURL != "" {
		t.Fatalf("missing file: %+v %v", c, err)
	}
	want := Config{ServerURL: "https://w.example", NetworkID: "n1", Theme: "dark",
		Session: &Session{StartedAt: time.Unix(1000, 0).UTC(), ExpiresAt: time.Unix(5000, 0).UTC()}}
	if err := Save(path, want); err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(path)
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode())
	}
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.ServerURL != want.ServerURL || got.NetworkID != "n1" || !got.Session.ExpiresAt.Equal(want.Session.ExpiresAt) {
		t.Fatalf("got %+v", got)
	}
}

func TestNormalizeServerURL(t *testing.T) {
	cases := map[string]string{
		"warrener.example.org":          "https://warrener.example.org",
		" https://Warrener.Example.org/": "https://warrener.example.org",
		"http://127.0.0.1:3300":         "http://127.0.0.1:3300",
		"https://example.org/warrener/": "https://example.org/warrener",
	}
	for in, want := range cases {
		got, err := NormalizeServerURL(in)
		if err != nil || got != want {
			t.Errorf("%q → %q, %v (want %q)", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "ftp://x", "https://u:p@x", "https://x/?a=1", "https://"} {
		if _, err := NormalizeServerURL(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}
