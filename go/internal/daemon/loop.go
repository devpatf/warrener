package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/wg"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/netmap"
)

// Backoff is exponential backoff with full jitter.
type Backoff struct {
	Min, Max time.Duration
	attempt  int
}

// Next returns the next delay.
func (b *Backoff) Next() time.Duration {
	if b.Min == 0 {
		b.Min = time.Second
	}
	if b.Max == 0 {
		b.Max = 60 * time.Second
	}
	d := b.Min << min(b.attempt, 16)
	if d > b.Max || d <= 0 {
		d = b.Max
	}
	b.attempt++
	// full jitter in [d/2, d)
	return d/2 + time.Duration(rand.Int64N(int64(d/2)+1))
}

// Reset starts over.
func (b *Backoff) Reset() { b.attempt = 0 }

type permanentErr struct{ error }

func permanent(err error) error {
	if err == nil {
		return nil
	}
	return permanentErr{err}
}

func (p permanentErr) Unwrap() error { return p.error }

// retry runs fn with backoff until it succeeds, returns a permanent error or
// ctx ends.
func retry(ctx context.Context, log *slog.Logger, what string, fn func() error) error {
	var b Backoff
	for {
		err := fn()
		if err == nil {
			return nil
		}
		var p permanentErr
		if errors.As(err, &p) {
			return p.error
		}
		delay := b.Next()
		log.Warn(what+" failed, retrying", "err", err, "in", delay.Round(time.Millisecond))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
}

// authError signals a 401 from the agent API.
type authError struct{ code string }

func (a authError) Error() string { return "unauthorized: " + a.code }

func asAuthError(err error) (authError, bool) {
	if api.StatusOf(err) != 401 {
		return authError{}, false
	}
	code := api.CodeOf(err)
	if code == "" {
		code = api.CodeTokenRevoked
	}
	return authError{code: code}, true
}

// Poller long-polls GET /netmap.
type Poller struct {
	Agent   *api.Agent
	Log     *slog.Logger
	Backoff Backoff
	// Cursor returns the last applied revision and hash; it is read once at
	// start, afterwards the poller advances its own cursor with every
	// delivered map (avoids re-polling with a stale cursor while the map is
	// still being applied).
	Cursor func() (int64, string)
	// OnError reports transient errors (for status display).
	OnError func(error)
}

// Run polls until ctx ends or a 401 arrives (returned as authError).
// Envelopes are delivered on out.
func (p *Poller) Run(ctx context.Context, out chan<- *netmap.Envelope) error {
	since, hash := p.Cursor()
	for {
		env, err := p.Agent.Netmap(ctx, since, hash)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			if ae, ok := asAuthError(err); ok {
				return ae
			}
			if p.OnError != nil {
				p.OnError(err)
			}
			delay := p.Backoff.Next()
			p.Log.Warn("netmap poll failed, keeping last map", "err", err, "retryIn", delay.Round(time.Millisecond))
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
			continue
		}
		p.Backoff.Reset()
		if p.OnError != nil {
			p.OnError(nil)
		}
		if env == nil { // 304
			continue
		}
		since, hash = env.Revision, env.Hash
		select {
		case out <- env:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// fileSource watches a static netmap file and re-delivers it on change.
func (d *Daemon) fileSource(ctx context.Context, out chan<- *netmap.Envelope) error {
	kind := netmap.KindPeer
	if d.opt.Gateway {
		kind = netmap.KindGateway
	}
	var lastSum string
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		raw, err := os.ReadFile(d.opt.NetmapFile)
		if err != nil {
			d.log.Error("read netmap file", "err", err)
		} else if sum := sha(raw); sum != lastSum {
			env, err := netmap.LoadFile(raw, kind)
			if err != nil {
				d.log.Error("parse netmap file", "err", err)
			} else {
				lastSum = sum
				select {
				case out <- env:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		}
	}
}

func sha(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// runSession is the main loop of a connected daemon.
func (d *Daemon) runSession(ctx context.Context) {
	d.mu.Lock()
	last := d.st.LastMap
	mode := d.st.Mode
	d.mu.Unlock()

	// Re-apply the last map right away: tunnels survive restarts and outages.
	if last != nil && d.opt.NetmapFile == "" {
		d.log.Info("applying last known netmap", "revision", last.Revision)
		d.applyEnvelope(ctx, last)
	}

	if mode == ipc.ModeMachine && d.opt.NetmapFile == "" {
		go d.syncRoutes(ctx)
		d.mu.Lock()
		advertiseExit, egress := d.st.AdvertiseExit, d.st.ExitEgress
		d.mu.Unlock()
		if advertiseExit {
			go d.syncExit(ctx, true, egress)
		}
	}

	envs := make(chan *netmap.Envelope)
	srcErr := make(chan error, 1)
	if d.opt.NetmapFile != "" {
		go func() { srcErr <- d.fileSource(ctx, envs) }()
	} else {
		p := &Poller{
			Agent:  d.agent(),
			Log:    d.log,
			Cursor: d.cursor,
			OnError: func(err error) {
				d.mu.Lock()
				prev := d.rt.lastErr
				if err == nil {
					d.rt.lastErr = ""
				} else {
					d.rt.lastErr = "server unreachable: " + err.Error()
				}
				changed := prev != d.rt.lastErr
				d.mu.Unlock()
				if changed {
					d.notify()
				}
			},
		}
		go func() { srcErr <- p.Run(ctx, envs) }()
		go d.statusLoop(ctx)
	}

	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case env := <-envs:
			d.applyEnvelope(ctx, env)
		case <-d.reapply:
			d.mu.Lock()
			applied := d.rt.applied
			d.mu.Unlock()
			if applied != nil {
				d.applyEnvelope(ctx, applied)
				d.notify()
			}
		case err := <-srcErr:
			var ae authError
			if errors.As(err, &ae) && d.authStale() {
				// The token was just rotated by a session renewal: poll again with the new one.
				select {
				case <-ctx.Done():
					return
				case <-time.After(time.Second):
				}
				p := &Poller{Agent: d.agent(), Log: d.log, Cursor: d.cursor}
				go func() { srcErr <- p.Run(ctx, envs) }()
				continue
			}
			if errors.As(err, &ae) {
				if d.handleAuth(ctx, ae.code) {
					// PEER_DISABLED: wait and poll again (an admin may re-enable).
					select {
					case <-ctx.Done():
						return
					case <-time.After(60 * time.Second):
					}
					d.mu.Lock()
					d.rt.fatal = ""
					d.mu.Unlock()
					p := &Poller{Agent: d.agent(), Log: d.log, Cursor: d.cursor}
					go func() { srcErr <- p.Run(ctx, envs) }()
					continue
				}
				return
			}
			return
		case <-tick.C:
			d.periodic(ctx)
		}
	}
}

func (d *Daemon) cursor() (int64, string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.st.LastMap == nil {
		return 0, ""
	}
	return d.st.LastMap.Revision, d.st.LastMap.Hash
}

// periodic handles local expiry: gateway peers whose session ended are
// pruned even without a new map, and an expired device session tears down.
func (d *Daemon) periodic(ctx context.Context) {
	now := d.deps.Now()
	d.mu.Lock()
	gw, applied := d.rt.gwMap, d.rt.applied
	prevActive := d.rt.activePeers
	mode, exp := d.st.Mode, d.st.ExpiresAt
	d.mu.Unlock()

	if mode == ipc.ModeDevice && exp != nil && !exp.After(now) && d.opt.NetmapFile == "" {
		d.log.Info("device session expired locally", "expiresAt", exp)
		d.expireSession(ctx)
		return
	}
	if gw != nil && applied != nil && activeKey(gw, now) != prevActive {
		d.log.Info("pruning expired peers")
		d.applyEnvelope(ctx, applied)
		return
	}
	d.retryFailedApply(ctx, now)
	d.retryExitProfile(ctx)
	d.checkHandshake(now)
}

// overlayRetry is how often a map refused for an overlay conflict is tried again.
const overlayRetry = 10 * time.Second

// retryFailedApply re-applies the current map with backoff after an apply error, so a
// transient host problem heals without waiting for the next map from the server.
func (d *Daemon) retryFailedApply(ctx context.Context, now time.Time) {
	d.mu.Lock()
	env := d.rt.applied
	failed := env != nil && d.rt.applyErr != "" && d.rt.applyErr != errNoGateway.Error()
	// Another tunnel holding our prefixes is not transient host trouble: check again every 10 s (a cheap
	// netlink listing), so the tunnel comes up soon after the other one is gone instead of after minutes.
	overlay := strings.Contains(d.rt.applyErr, wg.ErrOverlayConflict.Error())
	due := !now.Before(d.rt.applyRetryAt)
	if failed && due {
		if overlay {
			d.rt.applyRetryAt = now.Add(overlayRetry)
		} else {
			if d.rt.applyBackoff.Min == 0 {
				d.rt.applyBackoff = Backoff{Min: 10 * time.Second, Max: 5 * time.Minute}
			}
			d.rt.applyRetryAt = now.Add(d.rt.applyBackoff.Next())
		}
	}
	d.mu.Unlock()
	if failed && due {
		if overlay {
			d.log.Debug("re-checking overlay conflict", "revision", env.Revision)
		} else {
			d.log.Info("retrying failed netmap apply", "revision", env.Revision)
		}
		d.applyEnvelope(ctx, env)
	}
}

func activeKey(gw *netmap.GatewayMap, now time.Time) string {
	var ids []string
	for _, p := range gw.ActivePeers(now) {
		ids = append(ids, p.PublicKey)
	}
	sort.Strings(ids)
	return strings.Join(ids, ",")
}

// handleAuth reacts to a 401 and reports whether polling should resume later.
func (d *Daemon) handleAuth(ctx context.Context, code string) (resume bool) {
	d.log.Warn("server rejected credentials, tearing down", "code", code)
	d.teardown(ctx)
	switch code {
	case api.CodeSessionExpired:
		// Well before the known expiry this is an ended session (an administrator or the user
		// in the dashboard disconnected the device): don't renew it behind their back.
		d.mu.Lock()
		exp := d.st.ExpiresAt
		d.mu.Unlock()
		ended := exp != nil && exp.Sub(d.deps.Now()) > staleAuthWindow
		if ended {
			d.log.Info("device session was ended on the server; a new sign-in is required")
		}
		_ = d.withState(func(st *state.State) {
			st.Expired = true
			st.LastMap = nil
			if ended && st.Mode == ipc.ModeDevice {
				st.OAuth = nil
			}
		})
		return false
	case api.CodePeerDisabled:
		// Forget the cursor: the interface is gone, so after re-enabling the next poll must
		// fetch the full map even though it is unchanged on the server (it would 304 otherwise).
		_ = d.withState(func(st *state.State) { st.LastMap = nil })
		d.setFatal("peer disabled by an administrator")
		return true
	default: // TOKEN_REVOKED
		// The identity is gone on the server (peer deleted or token rotated elsewhere): forget
		// it, so status no longer shows the old peer and `wrn up --key` enrolls afresh. The
		// private key, server, mode and advertised routes stay.
		_ = d.withState(func(st *state.State) {
			st.LastMap = nil
			st.AgentToken = ""
			st.ExpiresAt = nil
			if st.Mode == ipc.ModeDevice {
				st.OAuth = nil
			} else {
				st.PeerID, st.NetworkID, st.NetworkName, st.Name, st.IPv4, st.IPv6 = "", "", "", "", "", ""
			}
		})
		d.mu.Lock()
		isDevice := d.st.Mode == ipc.ModeDevice
		d.mu.Unlock()
		if !isDevice {
			d.setFatal("agent token revoked (peer removed on the server); enroll again with `wrn up --key wek_…`")
		}
		return false
	}
}

func (d *Daemon) expireSession(ctx context.Context) {
	d.teardown(ctx)
	_ = d.withState(func(st *state.State) { st.Expired = true; st.LastMap = nil })
	// End the loop from outside the loop goroutine.
	go func() {
		d.ctl.Lock()
		defer d.ctl.Unlock()
		d.stopSessionLocked(false)
	}()
}

// statusLoop posts /status periodically.
func (d *Daemon) statusLoop(ctx context.Context) {
	ag := d.agent()
	t := time.NewTicker(d.opt.StatusInterval)
	defer t.Stop()
	first := time.After(2 * time.Second)
	for {
		select {
		case <-ctx.Done():
			return
		case <-first:
		case <-t.C:
		}
		rep := d.statusReport(ctx)
		if err := ag.Status(ctx, rep); err != nil && ctx.Err() == nil {
			if _, ok := asAuthError(err); ok {
				continue // the poller handles 401s
			}
			d.log.Debug("status report failed", "err", err)
		}
	}
}

// statusReport builds the POST /status body.
func (d *Daemon) statusReport(ctx context.Context) api.StatusReport {
	d.mu.Lock()
	rep := api.StatusReport{
		Version:       versionString(),
		UptimeSeconds: int64(d.deps.Now().Sub(d.started).Seconds()),
		Error:         d.rt.applyErr,
	}
	if a := d.rt.applied; a != nil {
		rep.AppliedRevision, rep.AppliedHash = a.Revision, a.Hash
	}
	pm, gw := d.rt.peerMap, d.rt.gwMap
	names := d.rt.counterNames
	exitNode, egress := d.rt.exitNode, d.st.ExitEgress
	d.mu.Unlock()
	if ex, ok := d.deps.Host.(wg.Exits); ok && exitNode {
		rep.Exit = &api.ExitStatus{EgressUp: ex.EgressUp(egress)}
	}

	if pm != nil {
		if s, err := d.peerStats(pm); err == nil && s != nil {
			rep.WG = []api.WGPeerStatus{wgStatus(*s)}
		}
	}
	if gw != nil {
		if dev, err := d.deps.Host.Device(d.iface()); err == nil && dev != nil {
			for _, p := range dev.Peers {
				rep.WG = append(rep.WG, wgStatus(p))
			}
		}
		rep.PolicyCounters = d.policyCounters(ctx, names)
	}
	return rep
}

// syncRoutes advertises the configured routes once per session.
func (d *Daemon) syncRoutes(ctx context.Context) {
	d.mu.Lock()
	routes, mode := d.st.AdvertiseRoutes, d.st.RouteMode
	d.mu.Unlock()
	if len(routes) == 0 {
		return
	}
	ag := d.agent()
	adv := make([]api.RouteAdvert, 0, len(routes))
	for _, r := range routes {
		adv = append(adv, api.RouteAdvert{CIDR: r, Mode: mode})
	}
	err := retry(ctx, d.log, "advertise routes", func() error {
		res, err := ag.PutRoutes(ctx, adv)
		if s := api.StatusOf(err); s >= 400 && s < 500 {
			return permanent(err)
		}
		if err == nil {
			for _, r := range res {
				d.log.Info("route advertised", "cidr", r.CIDR, "mode", r.Mode, "status", r.Status)
			}
		}
		return err
	})
	if err != nil && ctx.Err() == nil {
		d.log.Error("advertise routes failed", "err", err)
	}
}

func fmtErr(err error) string {
	if err == nil {
		return ""
	}
	return fmt.Sprint(err)
}
