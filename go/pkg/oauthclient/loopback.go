package oauthclient

import (
	"context"
	"errors"
	"fmt"
	"html"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// LoopbackOptions configures LoginLoopback.
type LoopbackOptions struct {
	// OpenBrowser opens the URL; nil uses xdg-open/open/the Windows URL handler. An error is not
	// fatal: the URL is also reported through ShowURL.
	OpenBrowser func(url string) error
	// ShowURL is called with the authorization URL before waiting (e.g. to
	// print "open this link if your browser didn't start").
	ShowURL func(url string)
	// Timeout for the whole interactive login (default 5 minutes).
	Timeout time.Duration
}

// ErrNoBrowser is returned by the default opener when no browser is available.
var ErrNoBrowser = errors.New("no browser available")

// DefaultOpenBrowser starts the browser: $BROWSER when set (the usual
// convention: a colon-separated list of commands, "%s" is replaced by the URL,
// otherwise the URL is appended), else the desktop's URL handler.
func DefaultOpenBrowser(u string) error {
	if cmds := BrowserCommands(os.Getenv("BROWSER"), u); len(cmds) > 0 {
		var err error
		for _, argv := range cmds {
			cmd := exec.Command(argv[0], argv[1:]...)
			if err = cmd.Start(); err == nil {
				go func() { _ = cmd.Wait() }()
				return nil
			}
		}
		return err
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", u)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", u)
	default:
		if _, err := exec.LookPath("xdg-open"); err != nil {
			return ErrNoBrowser
		}
		cmd = exec.Command("xdg-open", u)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// BrowserCommands parses a $BROWSER value into argv lists for url.
func BrowserCommands(env, url string) [][]string {
	var out [][]string
	for _, entry := range strings.Split(env, ":") {
		f := strings.Fields(entry)
		if len(f) == 0 {
			continue
		}
		subst := false
		for i, a := range f {
			if strings.Contains(a, "%s") {
				f[i] = strings.ReplaceAll(a, "%s", url)
				subst = true
			}
		}
		if !subst {
			f = append(f, url)
		}
		out = append(out, f)
	}
	return out
}

const callbackPage = `<!doctype html><html><head><meta charset="utf-8"><title>Warrener</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#0f1115;color:#e6e8eb}
div{text-align:center}h1{font-weight:600;font-size:1.4rem}p{color:#9aa3ad}</style></head>
<body><div><h1>%s</h1><p>%s</p></div></body></html>`

// LoginLoopback runs the authorization code + PKCE flow with a redirect to
// http://127.0.0.1:<random port>/callback (RFC 8252 §7.3).
func (c *Client) LoginLoopback(ctx context.Context, opt LoopbackOptions) (*Token, error) {
	if opt.Timeout == 0 {
		opt.Timeout = 5 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, opt.Timeout)
	defer cancel()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen on loopback: %w", err)
	}
	defer ln.Close()
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", ln.Addr().(*net.TCPAddr).Port)

	pkce, err := NewPKCE()
	if err != nil {
		return nil, err
	}
	state, err := randomString(16)
	if err != nil {
		return nil, err
	}
	authURL, err := c.AuthCodeURL(ctx, redirectURI, state, pkce)
	if err != nil {
		return nil, err
	}

	type result struct {
		code string
		err  error
	}
	done := make(chan result, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if q.Get("state") != state {
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, callbackPage, "Login failed", "State mismatch. Please start the login again.")
			return
		}
		if e := q.Get("error"); e != "" {
			fmt.Fprintf(w, callbackPage, "Login cancelled", html.EscapeString(e))
			select {
			case done <- result{err: &Error{Code: e, Description: q.Get("error_description")}}:
			default:
			}
			return
		}
		code := q.Get("code")
		if code == "" {
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, callbackPage, "Login failed", "No authorization code received.")
			return
		}
		fmt.Fprintf(w, callbackPage, "You're signed in", "You can close this window and return to the terminal.")
		select {
		case done <- result{code: code}:
		default:
		}
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		sctx, scancel := context.WithTimeout(context.Background(), time.Second)
		defer scancel()
		_ = srv.Shutdown(sctx)
	}()

	if opt.ShowURL != nil {
		opt.ShowURL(authURL)
	}
	open := opt.OpenBrowser
	if open == nil {
		open = DefaultOpenBrowser
	}
	_ = open(authURL)

	select {
	case <-ctx.Done():
		return nil, fmt.Errorf("waiting for browser login: %w", ctx.Err())
	case r := <-done:
		if r.err != nil {
			return nil, r.err
		}
		return c.Exchange(ctx, r.code, redirectURI, pkce)
	}
}
