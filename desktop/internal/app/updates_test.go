package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/devpatf/warrener/desktop/internal/ipc"
	"github.com/devpatf/warrener/desktop/internal/update"
)

func TestCheckUpdate(t *testing.T) {
	formats := update.Formats()
	if len(formats) == 0 {
		t.Skip("no package format on this system")
	}
	version := "9.9.9"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"version":"` + version + `","files":[{"name":"warrener-desktop.pkg","kind":"desktop","os":"` +
			runtime.GOOS + `","arch":"` + runtime.GOARCH + `","format":"` + formats[0] + `","size":42,"sha256":"` + strings.Repeat("0", 64) + `"}]}`))
	}))
	defer srv.Close()
	plat := &fakePlatform{}
	c := New(Options{Client: ipc.New(filepath.Join(t.TempDir(), "none.sock")), Platform: plat,
		ConfigPath: filepath.Join(t.TempDir(), "desktop.json"), Version: "0.3.0", Updates: true})
	c.cfg.ServerURL = srv.URL
	ctx := context.Background()

	if err := c.CheckUpdate(ctx); err != nil {
		t.Fatal(err)
	}
	u := c.View().Update
	if u == nil || u.Version != "9.9.9" || u.Size != 42 {
		t.Fatalf("update = %+v", u)
	}
	_ = c.CheckUpdate(ctx)
	n := 0
	for _, id := range plat.notes() {
		if id == "update" {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("announced %d times", n)
	}
	version = "0.3.0"
	_ = c.CheckUpdate(ctx)
	if c.View().Update != nil {
		t.Fatal("same version offered as update")
	}
}
