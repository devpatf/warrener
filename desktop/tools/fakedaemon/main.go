// Command fakedaemon serves the wrn daemon IPC API (docs/contracts.md §5) with canned data on a unix
// socket, so Warrener Desktop can be run and tested without a real daemon or any network changes.
//
//	go run ./tools/fakedaemon -socket /tmp/wrn.sock -state connected &
//	WARRENER_SOCKET=/tmp/wrn.sock ./build/bin/warrener-desktop
//
// Behaviour: /v1/up without a session → 401 NEEDS_LOGIN; with a session → connecting, connected
// after 1.5 s; /v1/down → disconnected; /v1/logout → logged_out. /v1/watch streams every change.
// /v1/route-all stores the choice; it is active while connected and -internet (the map allows it).
// Exit profiles: the "map" offers -profiles (id=name pairs); a chosen profile is allowed while offered
// and active once connected (the fake gateway steers at once).
package main

import (
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/devpatf/warrener/desktop/internal/ipc"
)

type daemon struct {
	mu       sync.Mutex
	st       ipc.Status
	session  bool
	watchers map[chan ipc.Status]struct{}
	ttl      time.Duration
	internet bool // the "map" allows routing all traffic
	profiles []ipc.ExitProfile
}

func (d *daemon) set(fn func(*ipc.Status)) {
	d.mu.Lock()
	fn(&d.st)
	// routeAllAllowed comes from the current map, which only exists while up.
	up := d.st.State == ipc.StateConnected || d.st.State == ipc.StateConnecting
	d.st.InternetAllowed = d.internet && up
	d.st.RouteAllAllowed = d.st.InternetAllowed
	d.st.ExitProfiles = nil
	if up {
		d.st.ExitProfiles = d.profiles
	}
	if d.st.ExitProfile != "" {
		d.st.RouteAllAllowed = up && d.st.OfferedProfile(d.st.ExitProfile) != nil
	}
	d.st.RouteAllActive = d.st.RouteAll && d.st.RouteAllAllowed && d.st.State == ipc.StateConnected
	s := d.st
	for w := range d.watchers {
		select {
		case w <- s:
		default:
		}
	}
	d.mu.Unlock()
}

func (d *daemon) connectedStatus(network *ipc.NetworkRef) func(*ipc.Status) {
	return func(s *ipc.Status) {
		now := time.Now().UTC()
		exp := now.Add(d.ttl)
		if s.ExpiresAt != nil && s.ExpiresAt.After(now) {
			exp = *s.ExpiresAt
		}
		s.State = ipc.StateConnected
		s.Peer = &ipc.Peer{ID: "p1", Name: "laptop", IPv4: "100.64.1.7", IPv6: "fd3a:12:34:101::7", DNSName: "laptop.home.warrener.internal"}
		s.Network = network
		s.Gateway = &ipc.Gateway{Endpoint: "gw.example.org:51820", LastHandshake: &now, RxBytes: 48213771, TxBytes: 6902115}
		s.ExpiresAt = &exp
		s.Error = ""
	}
}

var networks = []ipc.Network{{ID: "n-home", Name: "home", Color: "teal"}, {ID: "n-lab", Name: "lab", Color: "violet"}}

func main() {
	socket := flag.String("socket", "/tmp/wrn-fake.sock", "socket path")
	state := flag.String("state", "logged_out", "initial state: logged_out|connected|expired|error")
	ttl := flag.Duration("ttl", 8*time.Hour, "device session length")
	internet := flag.Bool("internet", true, "the network map allows routing all traffic")
	routeAll := flag.Bool("route-all", false, "initial route-all choice")
	profiles := flag.String("profiles", "x-web=Web via cobalt,x-all=Everything via hydra", "offered exit profiles (id=name,…)")
	exitProfile := flag.String("exit-profile", "", "initial way out (exit profile id; empty = gateway)")
	flag.Parse()

	d := &daemon{watchers: map[chan ipc.Status]struct{}{}, ttl: *ttl, internet: *internet,
		st: ipc.Status{State: ipc.StateLoggedOut, Mode: "device", ServerURL: os.Getenv("WARRENER_SERVER"), Version: "fake"}}
	home := &ipc.NetworkRef{ID: "n-home", Name: "home"}
	d.st.RouteAll = *routeAll
	d.st.ExitProfile = *exitProfile
	for _, kv := range strings.Split(*profiles, ",") {
		if id, name, ok := strings.Cut(strings.TrimSpace(kv), "="); ok && id != "" {
			d.profiles = append(d.profiles, ipc.ExitProfile{ID: id, Name: name})
		}
	}
	switch *state {
	case "connected":
		d.session = true
		d.set(d.connectedStatus(home))
	case "expired":
		exp := time.Now().Add(-time.Minute).UTC()
		d.st.State, d.st.ExpiresAt, d.st.Network = ipc.StateExpired, &exp, home
	case "error":
		d.session = true
		d.set(d.connectedStatus(home))
		d.st.State, d.st.Error = ipc.StateError, "gateway not answering"
	}

	writeJSON := func(w http.ResponseWriter, code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(v)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		writeJSON(w, 200, d.st)
	})
	mux.HandleFunc("GET /v1/watch", func(w http.ResponseWriter, r *http.Request) {
		ch := make(chan ipc.Status, 8)
		d.mu.Lock()
		d.watchers[ch] = struct{}{}
		first := d.st
		d.mu.Unlock()
		defer func() { d.mu.Lock(); delete(d.watchers, ch); d.mu.Unlock() }()
		w.Header().Set("Content-Type", "application/x-ndjson")
		enc := json.NewEncoder(w)
		fl := w.(http.Flusher)
		_ = enc.Encode(first)
		fl.Flush()
		tick := time.NewTicker(20 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case s := <-ch:
				_ = enc.Encode(s)
				fl.Flush()
			case <-tick.C:
				_, _ = w.Write([]byte("\n"))
				fl.Flush()
			}
		}
	})
	mux.HandleFunc("POST /v1/device/session", func(w http.ResponseWriter, r *http.Request) {
		var req ipc.DeviceSessionRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		d.mu.Lock()
		d.session = req.AccessToken != ""
		d.mu.Unlock()
		exp := time.Now().Add(d.ttl).UTC()
		d.set(func(s *ipc.Status) { s.ServerURL, s.ExpiresAt, s.State = req.ServerURL, &exp, ipc.StateDisconnected })
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /v1/up", func(w http.ResponseWriter, r *http.Request) {
		var req struct{ NetworkID string }
		_ = json.NewDecoder(r.Body).Decode(&req)
		d.mu.Lock()
		ok, st := d.session, d.st.State
		d.mu.Unlock()
		if !ok || st == ipc.StateExpired {
			writeJSON(w, 401, map[string]any{"statusCode": 401, "error": "Unauthorized", "message": "not logged in", "code": "NEEDS_LOGIN"})
			return
		}
		net := home
		for _, n := range networks {
			if n.ID == req.NetworkID {
				net = &ipc.NetworkRef{ID: n.ID, Name: n.Name}
			}
		}
		d.set(func(s *ipc.Status) {
			s.State, s.Network = ipc.StateConnecting, net
			s.Gateway = &ipc.Gateway{Endpoint: "gw.example.org:51820"}
		})
		go func() {
			time.Sleep(1500 * time.Millisecond)
			d.set(d.connectedStatus(net))
		}()
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /v1/down", func(w http.ResponseWriter, r *http.Request) {
		d.set(func(s *ipc.Status) { s.State, s.Gateway = ipc.StateDisconnected, nil })
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /v1/logout", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		d.session = false
		d.mu.Unlock()
		d.set(func(s *ipc.Status) {
			*s = ipc.Status{State: ipc.StateLoggedOut, Mode: "device", ServerURL: s.ServerURL, Version: "fake", RouteAll: s.RouteAll,
				ExitProfile: s.ExitProfile}
		})
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /v1/route-all", func(w http.ResponseWriter, r *http.Request) {
		var req ipc.RouteAllRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, 400, map[string]any{"statusCode": 400, "error": "Bad Request", "message": "invalid body", "code": "INVALID_REQUEST"})
			return
		}
		d.set(func(s *ipc.Status) {
			s.RouteAll = req.Enabled
			if req.ExitProfile != nil {
				s.ExitProfile = *req.ExitProfile
			}
		})
		d.mu.Lock()
		st := d.st
		d.mu.Unlock()
		writeJSON(w, 200, st)
	})
	mux.HandleFunc("GET /v1/networks", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"items": networks, "total": len(networks)})
	})
	mux.HandleFunc("GET /v1/resources", func(w http.ResponseWriter, r *http.Request) {
		items := []ipc.Resource{
			{Name: "cobalt", DNSName: "cobalt.home.warrener.internal", Address: "100.64.2.10", Services: []ipc.Service{{Protocol: "tcp", Ports: "22"}}, Via: "peer"},
			{Name: "nas", DNSName: "nas.home.warrener.internal", Address: "100.64.2.14", Services: []ipc.Service{{Protocol: "tcp", Ports: "443,5000"}}, Via: "peer"},
			{Name: "home-lan", Address: "192.168.1.0/24", CIDR: "192.168.1.0/24", Services: []ipc.Service{{Protocol: "icmp"}, {Protocol: "tcp", Ports: "80,443"}}, Via: "route"},
		}
		writeJSON(w, 200, map[string]any{"items": items, "total": len(items)})
	})

	_ = os.Remove(*socket)
	ln, err := net.Listen("unix", *socket)
	if err != nil {
		log.Fatal(err)
	}
	_ = os.Chmod(*socket, 0o660)
	log.Printf("fake wrn daemon on %s (state %s)", *socket, *state)
	log.Fatal(http.Serve(ln, mux))
}
