package oauthclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAS is a minimal Warrener authorization server.
type fakeAS struct {
	t          *testing.T
	srv        *httptest.Server
	mu         sync.Mutex
	challenge  string
	redirect   string
	devicePoll int
	refreshes  int
	revoked    []string
}

func newFakeAS(t *testing.T) *fakeAS {
	f := &fakeAS{t: t}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		b := f.srv.URL
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer": b, "authorization_endpoint": b + "/oauth/authorize", "token_endpoint": b + "/oauth/token",
			"device_authorization_endpoint": b + "/oauth/device/code", "revocation_endpoint": b + "/oauth/revoke",
			"code_challenge_methods_supported": []string{"S256"},
		})
	})
	mux.HandleFunc("/oauth/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("client_id") != ClientCLI || q.Get("response_type") != "code" ||
			!strings.Contains(q.Get("scope"), "offline_access") {
			http.Error(w, "bad request", 400)
			return
		}
		ru, _ := url.Parse(q.Get("redirect_uri"))
		if ru.Hostname() != "127.0.0.1" || ru.Path != "/callback" {
			http.Error(w, "bad redirect", 400)
			return
		}
		if q.Get("hostname") != "test-host" {
			http.Error(w, "missing hostname", 400)
			return
		}
		f.mu.Lock()
		f.challenge, f.redirect = q.Get("code_challenge"), q.Get("redirect_uri")
		f.mu.Unlock()
		http.Redirect(w, r, q.Get("redirect_uri")+"?code=thecode&state="+url.QueryEscape(q.Get("state")), http.StatusFound)
	})
	mux.HandleFunc("/oauth/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		f.mu.Lock()
		defer f.mu.Unlock()
		fail := func(code string) {
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
		}
		ok := func(at, rt string) {
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": at, "token_type": "Bearer", "expires_in": 900, "refresh_token": rt, "scope": DefaultScope})
		}
		switch r.Form.Get("grant_type") {
		case "authorization_code":
			if r.Form.Get("code") != "thecode" || S256(r.Form.Get("code_verifier")) != f.challenge || r.Form.Get("redirect_uri") != f.redirect {
				fail("invalid_grant")
				return
			}
			ok("at-code", "rt-1")
		case "refresh_token":
			if r.Form.Get("refresh_token") != "rt-1" {
				fail("invalid_grant")
				return
			}
			f.refreshes++
			ok("at-refreshed", "rt-2")
		case "urn:ietf:params:oauth:grant-type:device_code":
			f.devicePoll++
			switch f.devicePoll {
			case 1:
				fail("authorization_pending")
			case 2:
				fail("slow_down")
			default:
				ok("at-device", "rt-d")
			}
		default:
			fail("unsupported_grant_type")
		}
	})
	mux.HandleFunc("/oauth/device/code", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"device_code": "dc", "user_code": "ABCD-EFGH",
			"verification_uri": f.srv.URL + "/#/device", "expires_in": 600, "interval": 1})
	})
	mux.HandleFunc("/oauth/revoke", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		f.mu.Lock()
		f.revoked = append(f.revoked, r.Form.Get("token"))
		f.mu.Unlock()
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func TestS256Vector(t *testing.T) {
	// Reference value computed independently with Python hashlib + urlsafe_b64encode.
	if got := S256("dBjftJeZ4CVP-mJ92K9hHRbu5FZtRmWYJ6N5V9EAHCkM"); got != "62lshG3Gst6teNwtDV86ci2YBZhjFlrc_HiARjVF04Y" {
		t.Errorf("S256 = %s", got)
	}
	p, err := NewPKCE()
	if err != nil || len(p.Verifier) != 43 || p.Challenge != S256(p.Verifier) {
		t.Errorf("NewPKCE = %+v, %v", p, err)
	}
}

func TestLoginLoopback(t *testing.T) {
	as := newFakeAS(t)
	c := New(as.srv.URL, ClientCLI)
	c.Hostname = "test-host"
	var shown string
	tok, err := c.LoginLoopback(context.Background(), LoopbackOptions{
		Timeout: 10 * time.Second,
		ShowURL: func(u string) { shown = u },
		OpenBrowser: func(u string) error {
			// The "browser" follows the redirect to the loopback callback.
			go func() {
				resp, err := http.Get(u)
				if err == nil {
					resp.Body.Close()
				}
			}()
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if tok.AccessToken != "at-code" || tok.RefreshToken != "rt-1" || !tok.Valid() {
		t.Errorf("token = %+v", tok)
	}
	if !strings.HasPrefix(shown, as.srv.URL+"/oauth/authorize?") {
		t.Errorf("shown URL = %s", shown)
	}
}

func TestLoopbackStateMismatch(t *testing.T) {
	as := newFakeAS(t)
	c := New(as.srv.URL, ClientCLI)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, err := c.LoginLoopback(ctx, LoopbackOptions{OpenBrowser: func(u string) error {
		go func() {
			pu, _ := url.Parse(u)
			resp, err := http.Get(pu.Query().Get("redirect_uri") + "?code=thecode&state=forged")
			if err == nil {
				if resp.StatusCode != 400 {
					t.Errorf("forged state accepted: %d", resp.StatusCode)
				}
				resp.Body.Close()
			}
		}()
		return nil
	}})
	if err == nil {
		t.Fatal("expected timeout error")
	}
}

func TestDeviceFlow(t *testing.T) {
	pollUnit = 10 * time.Millisecond
	defer func() { pollUnit = time.Second }()
	as := newFakeAS(t)
	c := New(as.srv.URL, ClientCLI)
	dc, err := c.StartDevice(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if dc.UserCode != "ABCD-EFGH" {
		t.Errorf("user code = %s", dc.UserCode)
	}
	tok, err := c.PollDevice(context.Background(), dc)
	if err != nil {
		t.Fatal(err)
	}
	if tok.AccessToken != "at-device" || as.devicePoll != 3 {
		t.Errorf("token = %+v polls=%d", tok, as.devicePoll)
	}
}

func TestRefreshAndRevoke(t *testing.T) {
	as := newFakeAS(t)
	c := New(as.srv.URL, ClientCLI)
	tok, err := c.Refresh(context.Background(), "rt-1")
	if err != nil {
		t.Fatal(err)
	}
	if tok.AccessToken != "at-refreshed" || tok.RefreshToken != "rt-2" {
		t.Errorf("token = %+v", tok)
	}
	_, err = c.Refresh(context.Background(), "rt-1-reused")
	if !IsCode(err, "invalid_grant") {
		t.Errorf("err = %v", err)
	}
	if err := c.Revoke(context.Background(), "rt-2"); err != nil {
		t.Fatal(err)
	}
	if len(as.revoked) != 1 || as.revoked[0] != "rt-2" {
		t.Errorf("revoked = %v", as.revoked)
	}
}

func TestMetadataFallback(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	m, err := New(srv.URL, ClientCLI).Metadata(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if m.TokenEndpoint != srv.URL+"/oauth/token" || m.DeviceAuthorizationEndpoint != srv.URL+"/oauth/device/code" {
		t.Errorf("defaults = %+v", m)
	}
}

func TestParseClaims(t *testing.T) {
	// header.payload.sig with payload {"sub":"u1","cid":"warrener-desktop","exp":2000000000}
	tok := "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsImNpZCI6IndhcnJlbmVyLWRlc2t0b3AiLCJleHAiOjIwMDAwMDAwMDB9.sig"
	c, err := ParseClaims(tok)
	if err != nil {
		t.Fatal(err)
	}
	if c.Subject != "u1" || c.ClientID != ClientDesktop || c.ExpiresAt().Unix() != 2000000000 {
		t.Errorf("claims = %+v", c)
	}
	if _, err := ParseClaims("wpt_opaque"); err == nil {
		t.Error("expected error for opaque token")
	}
}

func TestBrowserCommands(t *testing.T) {
	u := "http://x/authorize?a=1"
	got := BrowserCommands("/usr/bin/capture --flag:firefox %s:", u)
	want := [][]string{{"/usr/bin/capture", "--flag", u}, {"firefox", u}}
	if len(got) != len(want) {
		t.Fatalf("got %q", got)
	}
	for i := range want {
		if strings.Join(got[i], " ") != strings.Join(want[i], " ") {
			t.Errorf("cmd %d = %q, want %q", i, got[i], want[i])
		}
	}
	if BrowserCommands("", u) != nil {
		t.Error("empty BROWSER must yield no commands")
	}
}
