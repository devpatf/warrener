// Package oauth implements the desktop login against the Warrener OAuth authorization server
// (docs/contracts.md §3): Authorization Code + PKCE (S256) with a loopback redirect (RFC 8252).
package oauth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"syscall"
	"time"
)

const (
	// ClientID is the seeded public client for Warrener Desktop.
	ClientID = "warrener-desktop"
	// Scope requested by the desktop app.
	Scope = "openid profile offline_access warrener"
)

// ErrCancelled is returned when the login was cancelled by the caller.
var ErrCancelled = errors.New("login cancelled")

// Metadata is the subset of RFC 8414 metadata the client needs.
type Metadata struct {
	Issuer                string   `json:"issuer"`
	AuthorizationEndpoint string   `json:"authorization_endpoint"`
	TokenEndpoint         string   `json:"token_endpoint"`
	RevocationEndpoint    string   `json:"revocation_endpoint,omitempty"`
	CodeChallengeMethods  []string `json:"code_challenge_methods_supported,omitempty"`
}

// Token is a successful token endpoint response.
type Token struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int    `json:"expires_in"`
	RefreshToken string `json:"refresh_token"`
	Scope        string `json:"scope"`
}

// Error is an RFC 6749 error response.
type Error struct {
	Code        string `json:"error"`
	Description string `json:"error_description,omitempty"`
}

func (e *Error) Error() string {
	if e.Description != "" {
		return "oauth: " + e.Code + ": " + e.Description
	}
	return "oauth: " + e.Code
}

// Discover fetches /.well-known/oauth-authorization-server. A server that answers but does not
// publish metadata yields the contract's default endpoints.
func Discover(ctx context.Context, hc *http.Client, serverURL string) (*Metadata, error) {
	base := strings.TrimRight(serverURL, "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/.well-known/oauth-authorization-server", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	res, err := hc.Do(req)
	if err != nil {
		return nil, reachError(base, err)
	}
	defer res.Body.Close()
	md := &Metadata{}
	if res.StatusCode == http.StatusOK {
		if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(md); err != nil {
			return nil, fmt.Errorf("%s does not look like a Warrener server (invalid metadata)", base)
		}
	} else if res.StatusCode != http.StatusNotFound {
		return nil, fmt.Errorf("%s answered %s for the OAuth metadata", base, res.Status)
	}
	if md.AuthorizationEndpoint == "" {
		md.AuthorizationEndpoint = base + "/oauth/authorize"
	}
	if md.TokenEndpoint == "" {
		md.TokenEndpoint = base + "/oauth/token"
	}
	if md.RevocationEndpoint == "" {
		md.RevocationEndpoint = base + "/oauth/revoke"
	}
	return md, nil
}

// reachError turns transport errors into a short, human sentence (keeping the cause for errors.Is).
func reachError(base string, err error) error {
	var dnsErr *net.DNSError
	var ue *url.Error
	switch {
	case errors.As(err, &dnsErr):
		return fmt.Errorf("cannot reach %s: server name not found: %w", base, err)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Errorf("cannot reach %s: connection refused: %w", base, err)
	case errors.As(err, &ue) && ue.Timeout():
		return fmt.Errorf("cannot reach %s: timed out: %w", base, err)
	}
	return fmt.Errorf("cannot reach %s: %w", base, err)
}

// NewVerifier returns a PKCE code_verifier (43 chars, base64url of 32 random bytes).
func NewVerifier() string { return randomString(32) }

// Challenge returns the S256 code_challenge for verifier.
func Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomString(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err) // crypto/rand never fails on Linux
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// LoginOptions configures Login.
type LoginOptions struct {
	ServerURL   string
	HTTPClient  *http.Client           // nil = 30 s timeout client
	OpenBrowser func(url string) error // required
	Timeout     time.Duration          // waiting for the browser; 0 = 5 min
	// ListenAddr is the loopback address to bind (default "127.0.0.1:0").
	ListenAddr string
	// Hostname is shown on the consent page ("Warrener Desktop on <hostname>"); "" = os.Hostname().
	Hostname string
}

// Login runs the interactive browser login and returns the tokens.
func Login(ctx context.Context, opts LoginOptions) (*Token, error) {
	if opts.OpenBrowser == nil {
		return nil, errors.New("oauth: OpenBrowser is required")
	}
	hc := opts.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	timeout := opts.Timeout
	if timeout == 0 {
		timeout = 5 * time.Minute
	}
	listen := opts.ListenAddr
	if listen == "" {
		listen = "127.0.0.1:0"
	}

	md, err := Discover(ctx, hc, opts.ServerURL)
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", listen)
	if err != nil {
		return nil, fmt.Errorf("cannot open loopback listener: %w", err)
	}
	redirectURI := "http://" + ln.Addr().String() + "/callback"
	verifier := NewVerifier()
	state := randomString(16)

	type result struct {
		code string
		err  error
	}
	results := make(chan result, 1)
	deliver := func(r result) {
		select {
		case results <- r:
		default:
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
			writePage(w, http.StatusBadRequest, false, "This sign-in link is not valid for this window. Start again from Warrener Desktop.")
			return // ignore: could be a stale tab or a forged request
		}
		if e := q.Get("error"); e != "" {
			oe := &Error{Code: e, Description: q.Get("error_description")}
			msg := "Sign-in was not completed."
			if e == "access_denied" {
				msg = "Access was denied. You can close this tab."
			}
			writePage(w, http.StatusOK, false, msg)
			deliver(result{err: oe})
			return
		}
		code := q.Get("code")
		if code == "" {
			writePage(w, http.StatusBadRequest, false, "The server did not return an authorization code.")
			deliver(result{err: errors.New("oauth: callback without code")})
			return
		}
		writePage(w, http.StatusOK, true, "You are signed in. You can close this tab and return to Warrener Desktop.")
		deliver(result{code: code})
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(ln)
	defer func() {
		sctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()

	authURL, err := url.Parse(md.AuthorizationEndpoint)
	if err != nil {
		return nil, fmt.Errorf("oauth: bad authorization endpoint: %w", err)
	}
	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", ClientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("code_challenge", Challenge(verifier))
	q.Set("code_challenge_method", "S256")
	q.Set("state", state)
	q.Set("scope", Scope)
	host := opts.Hostname
	if host == "" {
		host, _ = os.Hostname()
	}
	if host != "" {
		q.Set("hostname", host)
	}
	authURL.RawQuery = q.Encode()

	if err := opts.OpenBrowser(authURL.String()); err != nil {
		return nil, fmt.Errorf("cannot open the browser: %w", err)
	}

	wait, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var code string
	select {
	case r := <-results:
		if r.err != nil {
			return nil, r.err
		}
		code = r.code
	case <-wait.Done():
		if errors.Is(ctx.Err(), context.Canceled) {
			return nil, ErrCancelled
		}
		return nil, errors.New("sign-in timed out")
	}

	return Exchange(ctx, hc, md.TokenEndpoint, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"client_id":     {ClientID},
		"code_verifier": {verifier},
	})
}

// Exchange posts a form to the token endpoint.
func Exchange(ctx context.Context, hc *http.Client, tokenEndpoint string, form url.Values) (*Token, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	res, err := hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("token request failed: %w", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		oe := &Error{}
		if json.Unmarshal(body, oe) != nil || oe.Code == "" {
			return nil, fmt.Errorf("token endpoint answered %s", res.Status)
		}
		return nil, oe
	}
	tok := &Token{}
	if err := json.Unmarshal(body, tok); err != nil {
		return nil, fmt.Errorf("invalid token response: %w", err)
	}
	if tok.AccessToken == "" {
		return nil, errors.New("token response without access_token")
	}
	return tok, nil
}

// writePage renders the small page the browser shows after the redirect.
func writePage(w http.ResponseWriter, status int, ok bool, msg string) {
	title, accent, mark := "Sign-in failed", "#c2410c", "!"
	if ok {
		title, accent, mark = "Signed in", "#0f8a8a", "&#10003;"
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Warrener · %s</title><style>
:root{color-scheme:light dark;--bg:#f6f7f8;--fg:#1b1f24;--muted:#5b6470;--card:#fff;--line:#e3e6ea}
@media (prefers-color-scheme:dark){:root{--bg:#0e1114;--fg:#e8ebee;--muted:#98a1ab;--card:#161a1f;--line:#262c33}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 Inter,system-ui,sans-serif}
.c{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:32px 36px;max-width:380px;text-align:center}
.m{width:44px;height:44px;border-radius:50%%;margin:0 auto 14px;display:grid;place-items:center;color:#fff;background:%s;font-weight:600}
h1{font-size:18px;margin:0 0 6px;font-weight:600}p{margin:0;color:var(--muted)}</style></head>
<body><div class="c"><div class="m">%s</div><h1>%s</h1><p>%s</p></div></body></html>`,
		title, accent, mark, title, html.EscapeString(msg))
}
