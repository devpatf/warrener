package oauth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestChallengeRFC7636Vector(t *testing.T) {
	// RFC 7636 appendix B
	if got := Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"); got != "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" {
		t.Fatalf("challenge %s", got)
	}
	if v := NewVerifier(); len(v) != 43 {
		t.Fatalf("verifier length %d", len(v))
	}
}

// fakeAS is a minimal authorization server: /oauth/authorize redirects straight back with a code.
func fakeAS(t *testing.T, deny bool) (*httptest.Server, *url.Values) {
	t.Helper()
	var tokenForm url.Values
	var challenge string
	mux := http.NewServeMux()
	var srv *httptest.Server
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(Metadata{Issuer: srv.URL, AuthorizationEndpoint: srv.URL + "/oauth/authorize",
			TokenEndpoint: srv.URL + "/oauth/token", CodeChallengeMethods: []string{"S256"}})
	})
	mux.HandleFunc("/oauth/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("hostname") != "test-host" {
			t.Errorf("hostname %q", q.Get("hostname"))
		}
		if q.Get("client_id") != ClientID || q.Get("code_challenge_method") != "S256" || q.Get("scope") != Scope {
			t.Errorf("bad authorize query %v", q)
		}
		if !strings.HasPrefix(q.Get("redirect_uri"), "http://127.0.0.1:") || !strings.HasSuffix(q.Get("redirect_uri"), "/callback") {
			t.Errorf("bad redirect_uri %s", q.Get("redirect_uri"))
		}
		challenge = q.Get("code_challenge")
		back, _ := url.Parse(q.Get("redirect_uri"))
		bq := url.Values{"state": {q.Get("state")}}
		if deny {
			bq.Set("error", "access_denied")
		} else {
			bq.Set("code", "the-code")
		}
		back.RawQuery = bq.Encode()
		http.Redirect(w, r, back.String(), http.StatusFound)
	})
	mux.HandleFunc("/oauth/token", func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		tokenForm = r.PostForm
		if Challenge(r.PostForm.Get("code_verifier")) != challenge {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(Error{Code: "invalid_grant"})
			return
		}
		json.NewEncoder(w).Encode(Token{AccessToken: "at", TokenType: "Bearer", ExpiresIn: 900, RefreshToken: "rt"})
	})
	srv = httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, &tokenForm
}

// browser simulates the system browser following redirects.
func browser(u string) error {
	go func() {
		res, err := http.Get(u)
		if err == nil {
			res.Body.Close()
		}
	}()
	return nil
}

func TestLoginFlow(t *testing.T) {
	srv, form := fakeAS(t, false)
	tok, err := Login(context.Background(), LoginOptions{ServerURL: srv.URL + "/", Hostname: "test-host", OpenBrowser: browser, Timeout: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if tok.AccessToken != "at" || tok.RefreshToken != "rt" {
		t.Fatalf("token %+v", tok)
	}
	f := *form
	if f.Get("grant_type") != "authorization_code" || f.Get("code") != "the-code" || f.Get("client_id") != ClientID {
		t.Fatalf("token form %v", f)
	}
}

func TestLoginDenied(t *testing.T) {
	srv, _ := fakeAS(t, true)
	_, err := Login(context.Background(), LoginOptions{ServerURL: srv.URL, Hostname: "test-host", OpenBrowser: browser, Timeout: 10 * time.Second})
	var oe *Error
	if !errors.As(err, &oe) || oe.Code != "access_denied" {
		t.Fatalf("err %v", err)
	}
}

func TestLoginCancelled(t *testing.T) {
	srv, _ := fakeAS(t, false)
	ctx, cancel := context.WithCancel(context.Background())
	_, err := Login(ctx, LoginOptions{ServerURL: srv.URL, Hostname: "test-host", OpenBrowser: func(string) error { cancel(); return nil }})
	if !errors.Is(err, ErrCancelled) {
		t.Fatalf("err %v", err)
	}
}

func TestDiscoverFallback(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	md, err := Discover(context.Background(), http.DefaultClient, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if md.TokenEndpoint != srv.URL+"/oauth/token" || md.AuthorizationEndpoint != srv.URL+"/oauth/authorize" {
		t.Fatalf("md %+v", md)
	}
}
