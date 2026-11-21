// Package oauthclient implements the public-client side of the Warrener OAuth
// authorization server (docs/contracts.md §3): authorization code + PKCE with a
// loopback redirect (RFC 8252), the device authorization grant (RFC 8628),
// refresh and revocation. It is imported by Warrener Desktop.
package oauthclient

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Client IDs seeded by the server.
const (
	ClientCLI     = "wrn-cli"
	ClientDesktop = "warrener-desktop"
)

// DefaultScope is requested by Warrener clients.
const DefaultScope = "openid profile offline_access warrener"

// Metadata is the RFC 8414 authorization server metadata.
type Metadata struct {
	Issuer                      string   `json:"issuer"`
	AuthorizationEndpoint       string   `json:"authorization_endpoint"`
	TokenEndpoint               string   `json:"token_endpoint"`
	DeviceAuthorizationEndpoint string   `json:"device_authorization_endpoint"`
	RevocationEndpoint          string   `json:"revocation_endpoint"`
	CodeChallengeMethods        []string `json:"code_challenge_methods_supported"`
	GrantTypes                  []string `json:"grant_types_supported"`
}

// Token is a token response plus its absolute expiry.
type Token struct {
	AccessToken  string    `json:"accessToken"`
	TokenType    string    `json:"tokenType"`
	RefreshToken string    `json:"refreshToken"`
	Scope        string    `json:"scope,omitempty"`
	Expiry       time.Time `json:"expiry"`
}

// Valid reports whether the access token is present and not about to expire.
func (t *Token) Valid() bool {
	return t != nil && t.AccessToken != "" && time.Until(t.Expiry) > 30*time.Second
}

// Error is an RFC 6749 error response.
type Error struct {
	Status      int    `json:"-"`
	Code        string `json:"error"`
	Description string `json:"error_description"`
}

func (e *Error) Error() string {
	if e.Description != "" {
		return fmt.Sprintf("oauth: %s: %s", e.Code, e.Description)
	}
	return "oauth: " + e.Code
}

// IsCode reports whether err is an OAuth error with the given code.
func IsCode(err error, code string) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == code
}

// Client is an OAuth public client bound to one server.
type Client struct {
	ServerURL string
	ClientID  string
	Scope     string
	HTTP      *http.Client
	// Hostname is sent as the non-standard `hostname` authorize parameter
	// (shown on the consent page). New fills it with os.Hostname().
	Hostname string

	meta *Metadata
}

// New returns a client for the Warrener server at serverURL.
func New(serverURL, clientID string) *Client {
	host, _ := os.Hostname()
	return &Client{
		Hostname:  host,
		ServerURL: strings.TrimRight(serverURL, "/"),
		ClientID:  clientID,
		Scope:     DefaultScope,
		HTTP:      &http.Client{Timeout: 30 * time.Second},
	}
}

// Metadata fetches (and caches) the server metadata. If the server does not
// publish it, the documented default endpoints are used.
func (c *Client) Metadata(ctx context.Context) (*Metadata, error) {
	if c.meta != nil {
		return c.meta, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.ServerURL+"/.well-known/oauth-authorization-server", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch oauth metadata: %w", err)
	}
	defer resp.Body.Close()
	m := &Metadata{}
	if resp.StatusCode == http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(m); err != nil {
			return nil, fmt.Errorf("decode oauth metadata: %w", err)
		}
	} else if resp.StatusCode != http.StatusNotFound {
		return nil, fmt.Errorf("fetch oauth metadata: HTTP %d", resp.StatusCode)
	}
	def := func(p *string, path string) {
		if *p == "" {
			*p = c.ServerURL + path
		}
	}
	def(&m.AuthorizationEndpoint, "/oauth/authorize")
	def(&m.TokenEndpoint, "/oauth/token")
	def(&m.DeviceAuthorizationEndpoint, "/oauth/device/code")
	def(&m.RevocationEndpoint, "/oauth/revoke")
	c.meta = m
	return m, nil
}

func (c *Client) postForm(ctx context.Context, endpoint string, form url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		e := &Error{Status: resp.StatusCode}
		if json.Unmarshal(b, e) != nil || e.Code == "" {
			e.Code = "http_" + fmt.Sprint(resp.StatusCode)
			e.Description = strings.TrimSpace(string(b))
		}
		return e
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(b, out)
}

type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int64  `json:"expires_in"`
	RefreshToken string `json:"refresh_token"`
	Scope        string `json:"scope"`
}

func (c *Client) token(ctx context.Context, form url.Values) (*Token, error) {
	m, err := c.Metadata(ctx)
	if err != nil {
		return nil, err
	}
	form.Set("client_id", c.ClientID)
	var tr tokenResponse
	if err := c.postForm(ctx, m.TokenEndpoint, form, &tr); err != nil {
		return nil, err
	}
	if tr.AccessToken == "" {
		return nil, errors.New("oauth: token response without access_token")
	}
	exp := tr.ExpiresIn
	if exp <= 0 {
		exp = 900
	}
	return &Token{
		AccessToken:  tr.AccessToken,
		TokenType:    tr.TokenType,
		RefreshToken: tr.RefreshToken,
		Scope:        tr.Scope,
		Expiry:       time.Now().Add(time.Duration(exp) * time.Second),
	}, nil
}

// Refresh exchanges a refresh token (which rotates) for a new token pair.
func (c *Client) Refresh(ctx context.Context, refreshToken string) (*Token, error) {
	t, err := c.token(ctx, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refreshToken}})
	if err != nil {
		return nil, err
	}
	if t.RefreshToken == "" {
		t.RefreshToken = refreshToken
	}
	return t, nil
}

// Revoke revokes a token (best effort for callers).
func (c *Client) Revoke(ctx context.Context, token string) error {
	m, err := c.Metadata(ctx)
	if err != nil {
		return err
	}
	return c.postForm(ctx, m.RevocationEndpoint, url.Values{"token": {token}, "client_id": {c.ClientID}}, nil)
}

// ---- PKCE ----

// PKCE holds a code verifier and its S256 challenge.
type PKCE struct {
	Verifier  string
	Challenge string
}

// NewPKCE generates a random verifier (43 chars) and its challenge.
func NewPKCE() (PKCE, error) {
	v, err := randomString(32)
	if err != nil {
		return PKCE{}, err
	}
	return PKCE{Verifier: v, Challenge: S256(v)}, nil
}

// S256 computes the PKCE S256 challenge of a verifier.
func S256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomString(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// AuthCodeURL builds the authorization URL.
func (c *Client) AuthCodeURL(ctx context.Context, redirectURI, state string, p PKCE) (string, error) {
	m, err := c.Metadata(ctx)
	if err != nil {
		return "", err
	}
	q := url.Values{
		"response_type":         {"code"},
		"client_id":             {c.ClientID},
		"redirect_uri":          {redirectURI},
		"code_challenge":        {p.Challenge},
		"code_challenge_method": {"S256"},
		"state":                 {state},
		"scope":                 {c.Scope},
	}
	if c.Hostname != "" {
		q.Set("hostname", c.Hostname)
	}
	sep := "?"
	if strings.Contains(m.AuthorizationEndpoint, "?") {
		sep = "&"
	}
	return m.AuthorizationEndpoint + sep + q.Encode(), nil
}

// Exchange trades an authorization code for tokens.
func (c *Client) Exchange(ctx context.Context, code, redirectURI string, p PKCE) (*Token, error) {
	return c.token(ctx, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {p.Verifier},
	})
}

// ---- Device authorization grant ----

// DeviceCode is the response of the device authorization endpoint.
type DeviceCode struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

// StartDevice requests a device code.
func (c *Client) StartDevice(ctx context.Context) (*DeviceCode, error) {
	m, err := c.Metadata(ctx)
	if err != nil {
		return nil, err
	}
	var dc DeviceCode
	if err := c.postForm(ctx, m.DeviceAuthorizationEndpoint, url.Values{"client_id": {c.ClientID}, "scope": {c.Scope}}, &dc); err != nil {
		return nil, err
	}
	if dc.Interval <= 0 {
		dc.Interval = 5
	}
	if dc.ExpiresIn <= 0 {
		dc.ExpiresIn = 600
	}
	return &dc, nil
}

// pollUnit scales device-flow intervals (shortened in tests).
var pollUnit = time.Second

// PollDevice polls the token endpoint until the user approves, denies or the
// code expires, honouring interval and slow_down.
func (c *Client) PollDevice(ctx context.Context, dc *DeviceCode) (*Token, error) {
	interval := time.Duration(dc.Interval) * pollUnit
	deadline := time.Now().Add(time.Duration(dc.ExpiresIn) * time.Second)
	for {
		if time.Now().After(deadline) {
			return nil, &Error{Code: "expired_token", Description: "device code expired"}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}
		t, err := c.token(ctx, url.Values{
			"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
			"device_code": {dc.DeviceCode},
		})
		switch {
		case err == nil:
			return t, nil
		case IsCode(err, "authorization_pending"):
			continue
		case IsCode(err, "slow_down"):
			interval += 5 * pollUnit
			continue
		default:
			return nil, err
		}
	}
}
