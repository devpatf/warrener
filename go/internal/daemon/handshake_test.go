package daemon

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

// handshakeRig is a machine with an applied peer map whose gateway handshake the test sets.
func handshakeRig(t *testing.T, m *netmap.PeerMap) *rig {
	t.Helper()
	r := newRig(t, Options{})
	if err := r.d.applyPeer(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	r.d.rt.peerMap, r.d.rt.applied = m, mustEnv(t, netmap.KindPeer, m)
	r.d.st.Mode, r.d.st.AgentToken, r.d.st.ServerURL = ipc.ModeMachine, "wpt_x", "http://x"
	r.host.Links["wrn0"].Dev.ListenPort = 41000
	r.host.Reset()
	return r
}

func (r *rig) setHandshake(at time.Time) { r.host.Links["wrn0"].Dev.Peers[0].LastHandshakeTime = at }

func (r *rig) advance(d time.Duration) { r.now = r.now.Add(d); r.d.checkHandshake(r.now) }

func (r *rig) calls(sub string) (n int) {
	for _, c := range r.host.Calls {
		if strings.Contains(c, sub) {
			n++
		}
	}
	return n
}

func TestHandshakeWatchdogLeavesAHealthyTunnelAlone(t *testing.T) {
	r := handshakeRig(t, peerMap(t))
	r.setHandshake(r.now.Add(-100 * time.Second))
	for i := 0; i < 60; i++ {
		r.advance(5 * time.Second)
		r.setHandshake(r.now.Add(-100 * time.Second))
	}
	if len(r.host.Calls) != 0 {
		t.Errorf("healthy tunnel touched: %v", r.host.Calls)
	}
}

func TestHandshakeWatchdogNudgesThenRebindsThePort(t *testing.T) {
	r := handshakeRig(t, peerMap(t))
	r.setHandshake(r.now.Add(-48 * time.Hour))

	r.advance(5 * time.Second) // stale: nudge right away (keepalive off and on), no rebind yet
	if r.calls("wg peer update") != 2 || r.calls("listen-port") != 0 {
		t.Fatalf("first check: %v", r.host.Calls)
	}
	if p := r.host.Links["wrn0"].Dev.Peers[0]; p.PersistentKeepaliveInterval != 25*time.Second {
		t.Errorf("keepalive not restored: %v", p.PersistentKeepaliveInterval)
	}
	r.advance(5 * time.Second) // within the nudge interval: nothing
	if r.calls("wg peer update") != 2 {
		t.Fatalf("nudged too often: %v", r.host.Calls)
	}
	r.advance(30 * time.Second) // next nudge
	if r.calls("wg peer update") != 4 || r.calls("listen-port") != 0 {
		t.Fatalf("second nudge: %v", r.host.Calls)
	}
	r.advance(60 * time.Second) // 95 s stale: new port
	if r.calls("wg set wrn0 listen-port 0") != 1 {
		t.Fatalf("no rebind: %v", r.host.Calls)
	}
	if s := r.statusWithSession(); s.State != ipc.StateConnecting || !strings.Contains(s.Error, "changed the UDP port 1×") {
		t.Errorf("status = %+v", s)
	}

	// Further rebinds back off (2 min, 4 min, …).
	r.advance(60 * time.Second)
	if r.calls("listen-port") != 1 {
		t.Fatalf("rebound again too soon: %v", r.host.Calls)
	}
	r.advance(65 * time.Second)
	if r.calls("listen-port") != 2 {
		t.Fatalf("second rebind missing: %v", r.host.Calls)
	}

	// A handshake ends it.
	r.setHandshake(r.now)
	r.advance(5 * time.Second)
	if r.d.rt.hs.staleSince != (time.Time{}) || r.d.rt.hs.rebinds != 0 {
		t.Errorf("watch not reset: %+v", r.d.rt.hs)
	}
	if s := r.statusWithSession(); s.Error != "" {
		t.Errorf("status error after recovery: %q", s.Error)
	}
	n := len(r.host.Calls)
	for i := 0; i < 60; i++ { // a healthy tunnel handshakes every two minutes
		if i%24 == 0 {
			r.setHandshake(r.now)
		}
		r.advance(5 * time.Second)
	}
	if len(r.host.Calls) != n {
		t.Errorf("recovered tunnel touched: %v", r.host.Calls[n:])
	}
}

func TestHandshakeWatchdogGivesANewInterfaceTime(t *testing.T) {
	r := handshakeRig(t, peerMap(t)) // no handshake yet
	r.advance(5 * time.Second)
	r.advance(20 * time.Second)
	if len(r.host.Calls) != 0 {
		t.Fatalf("acted within the grace period: %v", r.host.Calls)
	}
	r.advance(10 * time.Second)
	if r.calls("wg peer update") != 2 {
		t.Fatalf("no nudge after the grace period: %v", r.host.Calls)
	}
}

func TestHandshakeWatchdogNeedsKeepalive(t *testing.T) {
	m := peerMap(t)
	m.Gateway.KeepaliveSeconds = 0
	r := handshakeRig(t, m)
	r.setHandshake(r.now.Add(-48 * time.Hour))
	for i := 0; i < 60; i++ {
		r.advance(5 * time.Second)
	}
	if len(r.host.Calls) != 0 {
		t.Errorf("idle tunnel without keepalive touched: %v", r.host.Calls)
	}
}

func TestHandshakeWatchdogSkipsGateways(t *testing.T) {
	r := handshakeRig(t, peerMap(t))
	r.d.st.Mode = ipc.ModeGateway
	r.setHandshake(r.now.Add(-48 * time.Hour))
	for i := 0; i < 60; i++ {
		r.advance(5 * time.Second)
	}
	if len(r.host.Calls) != 0 {
		t.Errorf("gateway touched: %v", r.host.Calls)
	}
}

// statusWithSession reads the status as a running session reports it.
func (r *rig) statusWithSession() ipc.Status {
	r.d.session = &session{}
	defer func() { r.d.session = nil }()
	return r.d.Status()
}
