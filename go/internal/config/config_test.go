package config

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

func TestCredentialsRoundTripAndRefresh(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "credentials.json")
	t.Setenv("WARRENER_CREDENTIALS", path)

	refreshes := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/oauth/token" {
			w.WriteHeader(404)
			return
		}
		_ = r.ParseForm()
		if r.Form.Get("refresh_token") != "rt-old" || r.Form.Get("client_id") != "wrn-cli" {
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
			return
		}
		refreshes++
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "at-new", "refresh_token": "rt-new", "expires_in": 900, "token_type": "Bearer"})
	}))
	defer srv.Close()

	c := &Credentials{ServerURL: srv.URL, ClientID: "wrn-cli", Token: &oauthclient.Token{AccessToken: "at-old", RefreshToken: "rt-old", Expiry: time.Now().Add(-time.Minute)}}
	if err := c.Save(); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v %v", fi, err)
	}
	loaded, err := LoadCredentials()
	if err != nil {
		t.Fatal(err)
	}
	src := NewRefreshingSource(loaded)
	tok, err := src.Token(context.Background())
	if err != nil || tok != "at-new" {
		t.Fatalf("token = %q %v", tok, err)
	}
	if tok, _ := src.Token(context.Background()); tok != "at-new" || refreshes != 1 {
		t.Errorf("second call refreshed again: %d", refreshes)
	}
	again, _ := LoadCredentials()
	if again.Token.RefreshToken != "rt-new" {
		t.Errorf("rotated token not persisted: %+v", again.Token)
	}
	if err := RemoveCredentials(); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadCredentials(); err != ErrNoCredentials {
		t.Errorf("err = %v", err)
	}
}

func TestNormalizeServerURL(t *testing.T) {
	for in, want := range map[string]string{"warrener.example": "https://warrener.example", "http://localhost:3300/": "http://localhost:3300", "": ""} {
		if got := NormalizeServerURL(in); got != want {
			t.Errorf("%q → %q, want %q", in, got, want)
		}
	}
}
