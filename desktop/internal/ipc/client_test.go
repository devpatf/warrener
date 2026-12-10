package ipc

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeDaemon serves handler on a unix socket in a temp dir.
func fakeDaemon(t *testing.T, handler http.Handler) *Client {
	t.Helper()
	dir, err := os.MkdirTemp("", "wrn-ipc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "wrn.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return New(sock)
}

func TestStatusAndUp(t *testing.T) {
	var gotUp upRequest
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"state":"connected","mode":"device","peer":{"id":"p1","name":"laptop","ipv4":"100.64.1.7","ipv6":"fd3a::7"},
			"network":{"id":"n1","name":"home"},"expiresAt":"2026-11-22T08:00:00Z","version":"0.1.0"}`)
	})
	mux.HandleFunc("POST /v1/up", func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&gotUp)
		w.WriteHeader(http.StatusNoContent)
	})
	c := fakeDaemon(t, mux)
	ctx := context.Background()

	s, err := c.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if s.State != StateConnected || s.Peer.IPv4 != "100.64.1.7" || s.Network.Name != "home" {
		t.Fatalf("unexpected status %+v", s)
	}
	if s.ExpiresAt == nil || !s.ExpiresAt.Equal(time.Date(2026, 11, 22, 8, 0, 0, 0, time.UTC)) {
		t.Fatalf("expiresAt %v", s.ExpiresAt)
	}
	if err := c.Up(ctx, "n1"); err != nil {
		t.Fatal(err)
	}
	if gotUp.NetworkID != "n1" {
		t.Fatalf("up body %+v", gotUp)
	}
}

func TestAPIErrorAndNeedsLogin(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/up", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, `{"statusCode":401,"error":"Unauthorized","message":"no device session","code":"LOGIN_REQUIRED"}`)
	})
	mux.HandleFunc("POST /v1/down", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	})
	c := fakeDaemon(t, mux)
	err := c.Up(context.Background(), "")
	var ae *APIError
	if !errors.As(err, &ae) || ae.Code != "LOGIN_REQUIRED" || !NeedsLogin(err) {
		t.Fatalf("got %v", err)
	}
	err = c.Down(context.Background())
	if !errors.As(err, &ae) || ae.StatusCode != 500 || ae.Message != "boom" || NeedsLogin(err) {
		t.Fatalf("got %#v", err)
	}
	if UnavailableReason(err) != "" {
		t.Fatal("api error must not count as unavailable")
	}
}

func TestListsNeverNil(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/networks", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"items":null}`) })
	mux.HandleFunc("GET /v1/resources", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"items":[{"name":"cobalt","address":"100.64.2.10"}],"total":1}`)
	})
	c := fakeDaemon(t, mux)
	n, err := c.Networks(context.Background())
	if err != nil || n == nil || len(n) != 0 {
		t.Fatalf("networks %v %v", n, err)
	}
	r, err := c.Resources(context.Background())
	if err != nil || len(r) != 1 || r[0].Services == nil {
		t.Fatalf("resources %v %v", r, err)
	}
}

func TestWatchStream(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/watch", func(w http.ResponseWriter, r *http.Request) {
		fl := w.(http.Flusher)
		for _, st := range []string{"logged_out", "connecting", "connected"} {
			io.WriteString(w, `{"state":"`+st+`"}`+"\n\n")
			fl.Flush()
		}
		io.WriteString(w, "not json\n")
	})
	c := fakeDaemon(t, mux)
	var got []State
	err := c.Watch(context.Background(), func(s Status) { got = append(got, s.State) })
	if !errors.Is(err, io.EOF) {
		t.Fatalf("err %v", err)
	}
	if len(got) != 3 || got[2] != StateConnected {
		t.Fatalf("got %v", got)
	}
}

func TestUnavailableReason(t *testing.T) {
	c := New(filepath.Join(t.TempDir(), "missing.sock"))
	_, err := c.Status(context.Background())
	if r := UnavailableReason(err); r != "not_running" {
		t.Fatalf("reason %q for %v", r, err)
	}
}

func TestRouteAll(t *testing.T) {
	var got []RouteAllRequest
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/route-all", func(w http.ResponseWriter, r *http.Request) {
		var b RouteAllRequest
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Errorf("body: %v", err)
		}
		got = append(got, b)
		if len(got) == 3 {
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, `{"statusCode":403,"error":"Forbidden","message":"only root may change this machine","code":"FORBIDDEN"}`)
			return
		}
		if len(got) == 2 {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		io.WriteString(w, `{"state":"connected","mode":"device","routeAll":true,"routeAllAllowed":true,"routeAllActive":true}`)
	})
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"state":"connected","mode":"device","routeAll":true}`)
	})
	c := fakeDaemon(t, mux)
	ctx := context.Background()

	s, err := c.RouteAll(ctx, true)
	if err != nil || s == nil || !s.RouteAll || !s.RouteAllAllowed || !s.RouteAllActive {
		t.Fatalf("route-all on: %+v %v", s, err)
	}
	s, err = c.RouteAll(ctx, false)
	if err != nil || s != nil {
		t.Fatalf("204 answer: %+v %v", s, err)
	}
	_, err = c.RouteAll(ctx, false)
	var ae *APIError
	if !errors.As(err, &ae) || ae.Code != "FORBIDDEN" || ae.StatusCode != 403 || NeedsLogin(err) {
		t.Fatalf("forbidden: %#v", err)
	}
	if len(got) != 3 || !got[0].Enabled || got[1].Enabled || got[2].Enabled {
		t.Fatalf("bodies %+v", got)
	}
	st, err := c.Status(ctx)
	if err != nil || !st.RouteAll || st.RouteAllAllowed || st.RouteAllActive {
		t.Fatalf("status %+v %v", st, err)
	}
}

func TestRouteAllRequestAlwaysSendsEnabled(t *testing.T) {
	b, _ := json.Marshal(RouteAllRequest{Enabled: false})
	if string(b) != `{"enabled":false}` {
		t.Fatalf("got %s", b)
	}
}

func TestSetRouteAllExitProfile(t *testing.T) {
	var raw []string
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/route-all", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		raw = append(raw, string(b))
		io.WriteString(w, `{"state":"connected","mode":"device","routeAll":true,"routeAllAllowed":true,"internetAllowed":true,"exitProfile":"x1",`+
			`"exitProfiles":[{"id":"x1","name":"web-via-cobalt","description":"Web through cobalt"}],`+
			`"exitNode":{"status":"approved","egress":"vpn","egressUp":false}}`)
	})
	c := fakeDaemon(t, mux)
	ctx := context.Background()
	x1, gw := "x1", ""
	s, err := c.SetRouteAll(ctx, RouteAllRequest{Enabled: true, ExitProfile: &x1})
	if err != nil || s == nil || s.ExitProfile != "x1" || len(s.ExitProfiles) != 1 || s.ExitProfiles[0].Description != "Web through cobalt" {
		t.Fatalf("status %+v %v", s, err)
	}
	if !s.InternetAllowed || !s.RouteAllAllowed {
		t.Fatalf("allowed flags %+v", s)
	}
	if p := s.OfferedProfile("x1"); p == nil || p.Name != "web-via-cobalt" || s.OfferedProfile("nope") != nil {
		t.Fatalf("offered %+v", p)
	}
	if n := s.ExitNode; n == nil || n.Status != "approved" || n.Egress != "vpn" || n.EgressUp == nil || *n.EgressUp {
		t.Fatalf("exit node %+v", n)
	}
	if _, err := c.SetRouteAll(ctx, RouteAllRequest{Enabled: true, ExitProfile: &gw}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RouteAll(ctx, false); err != nil {
		t.Fatal(err)
	}
	want := []string{`{"enabled":true,"exitProfile":"x1"}`, `{"enabled":true,"exitProfile":""}`, `{"enabled":false}`}
	for i := range want {
		if i >= len(raw) || strings.TrimSpace(raw[i]) != want[i] {
			t.Fatalf("bodies %q, want %q", raw, want)
		}
	}
}
