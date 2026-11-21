package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

func TestErrorParsing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"statusCode":403,"error":"Forbidden","message":"not in network","code":"NOT_ALLOWED_IN_NETWORK"}`))
	}))
	defer srv.Close()
	_, err := NewAgent(srv.URL, StaticToken("at")).CreateDevice(context.Background(), DeviceRequest{PublicKey: "k"})
	if StatusOf(err) != 403 || CodeOf(err) != "NOT_ALLOWED_IN_NETWORK" {
		t.Fatalf("err = %v", err)
	}
	if err.Error() != "not in network (HTTP 403, NOT_ALLOWED_IN_NETWORK)" {
		t.Errorf("msg = %q", err.Error())
	}
}

func TestListAllPages(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer wrn_key" {
			w.WriteHeader(401)
			return
		}
		off, _ := strconv.Atoi(r.URL.Query().Get("offset"))
		if r.URL.Query().Get("kind") != "machine" || r.URL.Query().Get("limit") != "500" {
			w.WriteHeader(400)
			return
		}
		items := []Peer{}
		for i := off; i < off+2 && i < 5; i++ {
			items = append(items, Peer{ID: strconv.Itoa(i)})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"items": items, "total": 5})
	}))
	defer srv.Close()
	ps, err := ListAll[Peer](context.Background(), NewAdmin(srv.URL, StaticToken("wrn_key")), "/peers?kind=machine")
	if err != nil || len(ps) != 5 || ps[4].ID != "4" {
		t.Fatalf("peers = %v %v", ps, err)
	}
}

func TestAgentEnrollStatusRoutes(t *testing.T) {
	var got map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/agent/v1/enroll":
			if r.Header.Get("Authorization") != "" {
				t.Error("enroll must not send auth")
			}
			_ = json.NewDecoder(r.Body).Decode(&got)
			_, _ = w.Write([]byte(`{"kind":"machine","peerId":"p","token":"wpt_t","networkId":"n","name":"cobalt","ipv4":"100.64.1.7","ipv6":"fd::7"}`))
		case "/api/agent/v1/status":
			w.WriteHeader(204)
		case "/api/agent/v1/routes":
			_, _ = w.Write([]byte(`{"routes":[{"id":"r","cidr":"192.168.1.0/24","mode":"masquerade","status":"pending"}]}`))
		case "/api/agent/v1/netmap":
			w.WriteHeader(304)
		}
	}))
	defer srv.Close()
	resp, err := NewAgent(srv.URL, nil).Enroll(context.Background(), EnrollRequest{EnrollmentKey: "wek_x", PublicKey: "pk", Hostname: "h", OS: "linux", Version: "v"})
	if err != nil || resp.Token != "wpt_t" || resp.IPv4 != "100.64.1.7" {
		t.Fatalf("enroll = %+v %v", resp, err)
	}
	if string(got["enrollmentKey"]) != `"wek_x"` || got["advertiseRoutes"] != nil {
		t.Errorf("body = %v", got)
	}
	ag := NewAgent(srv.URL, StaticToken("wpt_t"))
	if err := ag.Status(context.Background(), StatusReport{AppliedRevision: 1}); err != nil {
		t.Error(err)
	}
	rs, err := ag.PutRoutes(context.Background(), []RouteAdvert{{CIDR: "192.168.1.0/24", Mode: "masquerade"}})
	if err != nil || len(rs) != 1 || rs[0].Status != "pending" {
		t.Errorf("routes = %v %v", rs, err)
	}
	env, err := ag.Netmap(context.Background(), 1, "h")
	if err != nil || env != nil {
		t.Errorf("304 = %v %v", env, err)
	}
}

func TestParseDuration(t *testing.T) {
	d, err := ParseDuration("7d")
	if err != nil || d.Hours() != 168 {
		t.Errorf("%v %v", d, err)
	}
	if d, _ := ParseDuration("90m"); d.Minutes() != 90 {
		t.Errorf("%v", d)
	}
}

func TestListAllUnpagedFallback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("limit") {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"statusCode":400,"message":"property limit should not exist"}`))
			return
		}
		_, _ = w.Write([]byte(`{"items":[{"id":"r1","cidr":"10.0.0.0/24"}],"total":1}`))
	}))
	defer srv.Close()
	rs, err := ListAll[AdminRoute](context.Background(), NewAdmin(srv.URL, nil), "/routes?status=pending")
	if err != nil || len(rs) != 1 || rs[0].ID != "r1" {
		t.Fatalf("routes = %v %v", rs, err)
	}
}
