package daemon

import (
	"context"
	"errors"
	"time"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/version"
	"github.com/devpatf/warrener/go/pkg/ipc"
)

// A device session ends after the network's device-session TTL. While the user's login (the
// OAuth refresh token handed over by `wrn up` or Warrener Desktop) stays valid, the daemon
// renews the session itself: POST /devices with the same public key keeps peer and addresses
// and returns a new expiry and agent token (docs/contracts.md §4/§5). A new interactive
// sign-in is only needed once the login itself ends (logout, revoked, user disabled, or
// unused for the refresh-token lifetime) or an administrator ended the session.

const (
	renewRetryMin = 15 * time.Second
	renewRetryMax = 5 * time.Minute
	// renewFallbackLead: session start unknown (state from an older daemon) → renew this long
	// before expiry.
	renewFallbackLead = time.Hour
	// renewMaxSleep caps a single wait: monotonic timers stand still while a laptop sleeps, so
	// the due time is re-checked against the wall clock at least this often.
	renewMaxSleep = time.Minute
	// staleAuthWindow: a 401 this soon after a renewal is the rotated old token, not a
	// revoked session.
	staleAuthWindow = time.Minute
	renewTimeout    = 45 * time.Second
)

var errRenewSkipped = errors.New("session renewal not applicable")

// renewAt is when a session lasting from start to exp should be renewed: after two thirds of
// its lifetime, leaving a third to ride out server or network outages.
func renewAt(start *time.Time, exp time.Time) time.Time {
	if start != nil && exp.After(*start) {
		return start.Add(exp.Sub(*start) * 2 / 3)
	}
	return exp.Add(-renewFallbackLead)
}

// renewable reports whether the device session can be renewed without the user.
func (d *Daemon) renewable(st *state.State, rt *rtState) bool {
	return d.opt.NetmapFile == "" && st.Mode == ipc.ModeDevice && st.ServerURL != "" &&
		st.PeerID != "" && st.NetworkID != "" && st.OAuth != nil && st.OAuth.RefreshToken != "" &&
		rt.fatal == ""
}

// renewDue returns when the next renewal attempt is due; ok is false when there is nothing to
// renew (not renewable, tunnel down on purpose, or a session without expiry).
func (d *Daemon) renewDue() (due time.Time, ok bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	st := d.st
	if st == nil || !d.renewable(st, &d.rt) || st.Down {
		return time.Time{}, false
	}
	switch {
	case st.Expired:
		due = d.deps.Now()
	case st.ExpiresAt != nil:
		due = renewAt(st.SessionStartedAt, *st.ExpiresAt)
	default:
		return time.Time{}, false
	}
	if d.rt.renewRetryAt.After(due) {
		due = d.rt.renewRetryAt
	}
	return due, true
}

// renewLoop renews the device session in time, retrying with backoff while the server is
// unreachable, and reconnects after a session that expired meanwhile. Runs until ctx ends.
func (d *Daemon) renewLoop(ctx context.Context) {
	b := Backoff{Min: renewRetryMin, Max: renewRetryMax}
	for ctx.Err() == nil {
		changed := d.changes()
		var timer *time.Timer
		var fire <-chan time.Time
		if due, ok := d.renewDue(); ok {
			wait := due.Sub(d.deps.Now())
			if wait <= 0 {
				err := d.renewDevice(ctx)
				if ctx.Err() != nil {
					return
				}
				d.noteRenewal(err, &b)
				continue
			}
			timer = time.NewTimer(min(wait, renewMaxSleep))
			fire = timer.C
		}
		select {
		case <-ctx.Done():
		case <-changed:
		case <-fire:
		}
		if timer != nil {
			timer.Stop()
		}
	}
}

func (d *Daemon) noteRenewal(err error, b *Backoff) {
	if errors.Is(err, errRenewSkipped) {
		return
	}
	var delay time.Duration
	d.mu.Lock()
	if err == nil {
		b.Reset()
		// Minimum spacing, should the server hand out an expiry that is already due again.
		d.rt.renewRetryAt, d.rt.renewErr = d.deps.Now().Add(renewRetryMin), ""
	} else {
		delay = b.Next()
		d.rt.renewRetryAt = d.deps.Now().Add(delay)
		d.rt.renewErr = err.Error()
	}
	d.mu.Unlock()
	if err != nil {
		d.log.Warn("renewing device session failed", "err", err, "retryIn", delay.Round(time.Second))
		d.notify()
	}
}

// renewDevice renews the session if it is (still) renewable.
func (d *Daemon) renewDevice(ctx context.Context) error {
	d.ctl.Lock()
	defer d.ctl.Unlock()
	if _, ok := d.renewDue(); !ok {
		return errRenewSkipped
	}
	return d.renewDeviceLocked(ctx, true)
}

// renewDeviceLocked calls POST /devices for the current peer (ctl held). The tunnel stays up
// throughout; a running poller switches to the new agent token with its next request. With
// reconnect, a session loop that ended (expired session) is started again.
func (d *Daemon) renewDeviceLocked(ctx context.Context, reconnect bool) error {
	d.mu.Lock()
	server, pub, networkID, peerID := d.st.ServerURL, d.st.PublicKey(), d.st.NetworkID, d.st.PeerID
	d.rt.renewing = true
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.rt.renewing = false
		d.mu.Unlock()
	}()

	cctx, cancel := context.WithTimeout(ctx, renewTimeout)
	defer cancel()
	host, osName := sysInfo()
	resp, err := api.NewAgent(server, userTokenSource{d}).CreateDevice(cctx, api.DeviceRequest{
		NetworkID: networkID, PublicKey: pub, Hostname: host, OS: osName, Version: version.Version,
	})
	if err != nil {
		return err
	}
	now := d.deps.Now()
	exp := resp.ExpiresAt
	if err := d.withState(func(st *state.State) {
		if st.PeerID != resp.PeerID || st.NetworkID != resp.NetworkID {
			st.LastMap = nil
		}
		st.PeerID, st.AgentToken, st.NetworkID = resp.PeerID, resp.Token, resp.NetworkID
		st.Name, st.IPv4, st.IPv6 = resp.Name, resp.IPv4, resp.IPv6
		if exp.IsZero() {
			st.ExpiresAt, st.SessionStartedAt = nil, nil
		} else {
			st.ExpiresAt, st.SessionStartedAt = &exp, &now
		}
		st.Expired = false
	}); err != nil {
		return err
	}
	d.mu.Lock()
	d.rt.renewedAt = now
	d.mu.Unlock()
	d.log.Info("device session renewed", "peerId", resp.PeerID, "expiresAt", exp)

	if resp.PeerID != peerID {
		d.restartSessionLocked() // a different peer: start over with its map
		return nil
	}
	if reconnect && !d.sessionAliveLocked() && d.canRun() {
		d.restartSessionLocked()
	}
	return nil
}

// sessionAliveLocked reports whether the session loop is running (ctl held).
func (d *Daemon) sessionAliveLocked() bool {
	s := d.session
	if s == nil {
		return false
	}
	select {
	case <-s.done:
		return false
	default:
		return true
	}
}

// authStale reports whether a 401 from the agent API may stem from the token that a renewal
// just rotated (the poller then simply retries with the current token).
func (d *Daemon) authStale() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.rt.renewing || (!d.rt.renewedAt.IsZero() && d.deps.Now().Sub(d.rt.renewedAt) < staleAuthWindow)
}

// needsLogin reports whether err means the stored user login is gone.
func needsLogin(err error) bool {
	var ie *ipcError
	if errors.As(err, &ie) && ie.code == ipc.CodeNeedsLogin {
		return true
	}
	return api.StatusOf(err) == 401
}
