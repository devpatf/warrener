package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

func TestRenewAt(t *testing.T) {
	start := time.Date(2026, 11, 22, 0, 0, 0, 0, time.UTC)
	exp := start.Add(12 * time.Hour)
	if got := renewAt(&start, exp); !got.Equal(start.Add(8 * time.Hour)) {
		t.Errorf("renewAt = %s, want start+8h", got)
	}
	if got := renewAt(nil, exp); !got.Equal(exp.Add(-time.Hour)) {
		t.Errorf("renewAt without start = %s, want exp-1h", got)
	}
}

// renewServer fakes POST /devices (+ token refresh). Every call rotates the agent token.
type renewServer struct {
	srv       *httptest.Server
	devices   atomic.Int32
	refreshes atomic.Int32
	status    atomic.Int32 // non-zero: answer POST /devices with this status
	lastNet   atomic.Value
}

func newRenewServer(t *testing.T) *renewServer {
	rs := &renewServer{}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/agent/v1/devices", func(w http.ResponseWriter, r *http.Request) {
		n := rs.devices.Add(1)
		if s := rs.status.Load(); s != 0 {
			w.WriteHeader(int(s))
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "nope", "code": "NOT_ALLOWED_IN_NETWORK"})
			return
		}
		if r.Header.Get("Authorization") != "Bearer at-1" && r.Header.Get("Authorization") != "Bearer at-2" {
			w.WriteHeader(401)
			return
		}
		var req api.DeviceRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		rs.lastNet.Store(req.NetworkID)
		_ = json.NewEncoder(w).Encode(map[string]any{"peerId": "p1", "token": "wpt_new" + string(rune('0'+n)), "networkId": "n1",
			"name": "laptop", "ipv4": "100.64.5.2", "ipv6": "fd3a::5:2",
			"expiresAt": time.Date(2026, 11, 22, 0, 0, 0, 0, time.UTC).Format(time.RFC3339)})
	})
	var used sync.Map
	mux.HandleFunc("POST /oauth/token", func(w http.ResponseWriter, r *http.Request) {
		rs.refreshes.Add(1)
		_ = r.ParseForm()
		if _, dup := used.LoadOrStore(r.Form.Get("refresh_token"), true); dup {
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
			return
		}
		time.Sleep(20 * time.Millisecond) // widen the race window
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "at-2", "token_type": "Bearer", "expires_in": 900, "refresh_token": "rt-2"})
	})
	mux.HandleFunc("GET /api/agent/v1/netmap", func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	mux.HandleFunc("POST /api/agent/v1/status", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	rs.srv = httptest.NewServer(mux)
	t.Cleanup(rs.srv.Close)
	return rs
}

// deviceRig is a device-mode daemon whose session (started 12 h before r.now) is due for renewal.
func deviceRig(t *testing.T, server string, accessValid bool) *rig {
	r := newRig(t, Options{})
	start, exp := r.now.Add(-11*time.Hour), r.now.Add(time.Hour)
	st := r.d.st
	st.Mode, st.ServerURL, st.PeerID, st.NetworkID, st.AgentToken = ipc.ModeDevice, server, "p1", "n1", "wpt_old"
	st.ExpiresAt, st.SessionStartedAt = &exp, &start
	tok := &oauthclient.Token{AccessToken: "at-1", RefreshToken: "rt-1", TokenType: "Bearer", Expiry: time.Now().Add(10 * time.Minute)}
	if !accessValid {
		tok.Expiry = time.Now().Add(-time.Minute)
	}
	st.OAuth, st.OAuthClientID = tok, oauthclient.ClientCLI
	return r
}

func TestRenewDeviceSession(t *testing.T) {
	rs := newRenewServer(t)
	r := deviceRig(t, rs.srv.URL, true)
	if due, ok := r.d.renewDue(); !ok || due.After(r.now) {
		t.Fatalf("renewDue = %s %v, want due now", due, ok)
	}
	if s := r.d.Status(); !s.AutoRenew {
		t.Errorf("status.autoRenew = false, want true")
	}
	if err := r.d.renewDevice(context.Background()); err != nil {
		t.Fatal(err)
	}
	st := r.d.st
	if st.AgentToken == "wpt_old" || st.Expired || st.ExpiresAt == nil || !st.ExpiresAt.Equal(time.Date(2026, 11, 22, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("state after renewal: token=%s expired=%v exp=%v", st.AgentToken, st.Expired, st.ExpiresAt)
	}
	if st.SessionStartedAt == nil || !st.SessionStartedAt.Equal(r.now) {
		t.Errorf("sessionStartedAt = %v, want now", st.SessionStartedAt)
	}
	if got, _ := rs.lastNet.Load().(string); got != "n1" {
		t.Errorf("renewal asked for network %q, want n1 (must not switch networks)", got)
	}
	// Next renewal after two thirds of the new 12 h lifetime.
	if due, ok := r.d.renewDue(); !ok || !due.Equal(r.now.Add(8*time.Hour)) {
		t.Errorf("next renewDue = %s %v, want now+8h", due, ok)
	}
	if !r.d.authStale() {
		t.Error("a 401 right after the renewal must count as stale (rotated token)")
	}
}

func TestRenewDueSkips(t *testing.T) {
	r := deviceRig(t, "http://x", true)
	r.d.st.Down = true
	if _, ok := r.d.renewDue(); ok {
		t.Error("renewal while the tunnel is down on purpose")
	}
	r.d.st.Down = false
	r.d.st.OAuth = nil
	if _, ok := r.d.renewDue(); ok {
		t.Error("renewal without a stored login")
	}
	if s := r.d.Status(); s.AutoRenew {
		t.Error("autoRenew without a stored login")
	}
	r2 := deviceRig(t, "http://x", true)
	r2.d.rt.fatal = "peer disabled by an administrator"
	if _, ok := r2.d.renewDue(); ok {
		t.Error("renewal of a disabled peer")
	}
}

func TestRenewFailureBacksOff(t *testing.T) {
	rs := newRenewServer(t)
	rs.status.Store(403)
	r := deviceRig(t, rs.srv.URL, true)
	b := Backoff{Min: renewRetryMin, Max: renewRetryMax}
	err := r.d.renewDevice(context.Background())
	if err == nil {
		t.Fatal("renewal should fail")
	}
	r.d.noteRenewal(err, &b)
	if r.d.st.AgentToken != "wpt_old" {
		t.Error("failed renewal must keep the old token")
	}
	due, ok := r.d.renewDue()
	if !ok || !due.After(r.now) {
		t.Errorf("after failure renewDue = %s %v, want a later retry", due, ok)
	}
	r.d.st.Expired = true
	if s := r.d.Status(); s.State != ipc.StateExpired || s.Error == "" {
		t.Errorf("expired status should explain the failing renewal: %+v", s)
	}
}

func TestUpRenewsExpiredSession(t *testing.T) {
	rs := newRenewServer(t)
	r := deviceRig(t, rs.srv.URL, true)
	r.d.st.Expired = true
	if err := r.d.up(context.Background(), []byte(`{}`)); err != nil {
		t.Fatalf("up: %v", err)
	}
	defer func() {
		r.d.ctl.Lock()
		r.d.stopSessionLocked(false)
		r.d.ctl.Unlock()
	}()
	if rs.devices.Load() != 1 || r.d.st.Expired || r.d.session == nil {
		t.Errorf("devices=%d expired=%v running=%v", rs.devices.Load(), r.d.st.Expired, r.d.session != nil)
	}

	// Without a stored login the old answer stays: sign in again.
	r2 := deviceRig(t, rs.srv.URL, true)
	r2.d.st.Expired, r2.d.st.OAuth = true, nil
	if err := r2.d.up(context.Background(), []byte(`{}`)); !isIPCCode(err, ipc.CodeSessionExpired) {
		t.Errorf("up without login = %v, want SESSION_EXPIRED", err)
	}
}

func isIPCCode(err error, code string) bool {
	ie, ok := err.(*ipcError)
	return ok && ie.code == code
}

func TestSessionEndedByAdminNeedsLogin(t *testing.T) {
	// SESSION_EXPIRED long before the known expiry: ended on the server → no auto-renewal.
	r := deviceRig(t, "http://x", true)
	r.d.handleAuth(context.Background(), api.CodeSessionExpired)
	if r.d.st.OAuth != nil || r.d.Status().AutoRenew {
		t.Error("an ended session must not be renewed automatically")
	}
	// At the expiry it is the regular end of the session: keep the login and renew.
	r2 := deviceRig(t, "http://x", true)
	exp := r2.now.Add(10 * time.Second)
	r2.d.st.ExpiresAt = &exp
	r2.d.handleAuth(context.Background(), api.CodeSessionExpired)
	if r2.d.st.OAuth == nil || !r2.d.st.Expired {
		t.Error("a naturally expired session keeps the login for renewal")
	}
	if due, ok := r2.d.renewDue(); !ok || due.After(r2.now) {
		t.Errorf("renewDue after expiry = %s %v, want now", due, ok)
	}
}

func TestUserTokenRefreshesOnce(t *testing.T) {
	rs := newRenewServer(t)
	r := deviceRig(t, rs.srv.URL, false)
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tok, err := r.d.userToken(context.Background())
			if err == nil && tok != "at-2" {
				t.Errorf("token = %q", tok)
			}
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Errorf("concurrent userToken: %v", err)
		}
	}
	if n := rs.refreshes.Load(); n != 1 {
		t.Errorf("refreshes = %d, want 1 (a second refresh with the same token revokes the login)", n)
	}
	if r.d.st.OAuth == nil || r.d.st.OAuth.RefreshToken != "rt-2" {
		t.Errorf("rotated refresh token not stored: %+v", r.d.st.OAuth)
	}
}

func TestRetryFailedApply(t *testing.T) {
	r := newRig(t, Options{})
	pm := peerMap(t)
	env := mustEnv(t, "peer", pm)
	r.host.AddrErr = errors.New("device busy")
	r.d.applyEnvelope(context.Background(), env)
	if r.d.rt.applyErr == "" {
		t.Fatal("apply should fail")
	}
	r.host.AddrErr = nil
	r.d.retryFailedApply(context.Background(), r.now)
	if r.d.rt.applyErr != "" {
		t.Errorf("retry did not heal: %s", r.d.rt.applyErr)
	}
}
