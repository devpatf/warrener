package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestNewer(t *testing.T) {
	for _, c := range []struct {
		server, current string
		want            bool
	}{
		{"0.3.1", "0.3.0", true},
		{"0.10.0", "0.9.9", true},
		{"1.0.0", "0.99.99", true},
		{"0.3.0", "0.3.0", false},
		{"0.2.9", "0.3.0", false},
		{"0.3.0+rc.1", "0.2.1", true},
		{"0.3.0", "0.1.0~git1a2b3c", false}, // dev builds never update
		{"0.3.0", "dev", false},
		{"", "0.3.0", false},
	} {
		if got := Newer(c.server, c.current); got != c.want {
			t.Errorf("Newer(%q, %q) = %v", c.server, c.current, got)
		}
	}
}

func TestPick(t *testing.T) {
	m := &Manifest{Version: "0.3.0", Files: []File{
		{Name: "wrn-amd64.deb", Kind: "cli", OS: "linux", Arch: "amd64", Format: "deb"},
		{Name: "warrener-desktop-amd64.rpm", Kind: "desktop", OS: "linux", Arch: "amd64", Format: "rpm"},
		{Name: "warrener-desktop-amd64.deb", Kind: "desktop", OS: "linux", Arch: "amd64", Format: "deb"},
		{Name: "warrener-desktop-windows-arm64-setup.exe", Kind: "desktop", OS: "windows", Arch: "arm64", Format: "exe"},
	}}
	if f := Pick(m, "linux", "amd64", []string{"deb"}); f == nil || f.Name != "warrener-desktop-amd64.deb" {
		t.Fatalf("linux deb: %+v", f)
	}
	if f := Pick(m, "windows", "arm64", []string{"exe"}); f == nil || f.Format != "exe" {
		t.Fatalf("windows: %+v", f)
	}
	mac := &Manifest{Files: []File{{Name: "warrener-desktop-macos-universal.pkg", Kind: "desktop", OS: "macos", Arch: "universal", Format: "pkg"}}}
	if f := Pick(mac, "darwin", "arm64", []string{"pkg"}); f == nil || f.Format != "pkg" {
		t.Fatalf("macos: %+v", f)
	}
	if f := Pick(m, "linux", "arm64", []string{"deb"}); f != nil {
		t.Fatalf("no arm64 package expected: %+v", f)
	}
}

func TestFetchAndDownload(t *testing.T) {
	pkg := []byte("package bytes")
	sum := sha256.Sum256(pkg)
	mux := http.NewServeMux()
	mux.HandleFunc("/downloads/manifest.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"version":"0.3.1","files":[{"name":"warrener-desktop-amd64.deb","kind":"desktop","os":"linux","arch":"amd64","format":"deb","size":13,"sha256":"` + hex.EncodeToString(sum[:]) + `"}]}`))
	})
	mux.HandleFunc("/downloads/warrener-desktop-amd64.deb", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(pkg) })
	srv := httptest.NewServer(mux)
	defer srv.Close()
	ctx := context.Background()

	m, err := Fetch(ctx, srv.Client(), srv.URL+"/")
	if err != nil || m.Version != "0.3.1" || len(m.Files) != 1 {
		t.Fatalf("fetch: %+v %v", m, err)
	}
	dir := t.TempDir()
	f := m.Files[0]
	p, err := Download(ctx, srv.Client(), srv.URL+"/downloads/"+f.Name, f.SHA256, dir, f.Name)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(p); string(b) != string(pkg) {
		t.Fatalf("content %q", b)
	}
	bad := hex.EncodeToString(make([]byte, 32))
	if _, err := Download(ctx, srv.Client(), srv.URL+"/downloads/"+f.Name, bad, dir, "x.deb"); err == nil {
		t.Fatal("checksum mismatch accepted")
	}
	if _, err := os.Stat(filepath.Join(dir, "x.deb")); !os.IsNotExist(err) {
		t.Fatal("mismatching download left behind")
	}
	srv404 := httptest.NewServer(http.NotFoundHandler())
	defer srv404.Close()
	if _, err := Fetch(ctx, srv404.Client(), srv404.URL); err != ErrNoManifest {
		t.Fatalf("no manifest: %v", err)
	}
}
