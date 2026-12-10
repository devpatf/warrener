package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/config"
	"github.com/devpatf/warrener/go/internal/daemon"
	"github.com/devpatf/warrener/go/pkg/ipc"
)

func newUp() *cobra.Command {
	var (
		network, key, name, routeMode string
		exitEgress                    string
		tags, routes                  []string
		device, reenroll, exit        bool
		wait                          time.Duration
	)
	cmd := &cobra.Command{
		Use:   "up",
		Short: "Connect this device (browser login) or enroll a machine with --key",
		Example: `  wrn up                                   # device: sign in and connect
  wrn up --network home
  sudo wrn up --key wek_… --tags server
  sudo wrn up --key wek_… --advertise-routes 192.168.1.0/24
  sudo wrn up --advertise-exit --exit-egress vpn0   # offer this machine's uplink as exit node`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			c := ipc.NewClient(g.socket)
			st, err := c.Status(ctx)
			if err != nil {
				return daemonDown(err)
			}
			exitChanged := cmd.Flags().Changed("advertise-exit") || cmd.Flags().Changed("exit-egress")
			if key != "" || st.Mode == ipc.ModeMachine && (len(routes) > 0 || cmd.Flags().Changed("advertise-routes") || exitChanged) {
				server := config.NormalizeServerURL(g.server)
				if server == "" && key != "" {
					server = st.ServerURL
				}
				if key != "" && server == "" {
					return errors.New("--server is required with --key")
				}
				if !isAdmin() {
					return errors.New("enrolling a machine requires " + adminHint)
				}
				req := ipc.MachineEnrollRequest{ServerURL: server, EnrollmentKey: key, Name: name, Tags: tags,
					AdvertiseRoutes: routes, RouteMode: routeMode, Force: reenroll}
				if routes == nil && cmd.Flags().Changed("advertise-routes") {
					req.AdvertiseRoutes = []string{}
				}
				if cmd.Flags().Changed("advertise-exit") {
					req.AdvertiseExit = &exit
				}
				if cmd.Flags().Changed("exit-egress") {
					req.ExitEgress = &exitEgress
					if !cmd.Flags().Changed("advertise-exit") {
						t := true
						req.AdvertiseExit = &t
					}
				}
				after, err := c.MachineEnroll(ctx, req)
				if err != nil {
					return err
				}
				if !g.json && after != nil && after.Peer != nil {
					if st.Peer != nil && st.Peer.ID != "" && st.Peer.ID == after.Peer.ID && !reenroll {
						fmt.Fprintf(errOut, "%s Already enrolled as %s; advertised routes and exit node updated %s\n", green("✓"), bold(after.Peer.Name),
							dim("(use --reenroll to enroll again)"))
					} else {
						fmt.Fprintf(errOut, "%s Enrolled as %s (%s)\n", green("✓"), bold(after.Peer.Name), strings.TrimSpace(after.Peer.IPv4+"  "+after.Peer.IPv6))
					}
				}
			} else {
				if err := deviceUp(ctx, c, st, network, device); err != nil {
					return err
				}
			}
			return waitConnected(ctx, c, wait)
		},
	}
	f := cmd.Flags()
	f.StringVar(&network, "network", "", "network to join (slug, name or id; device mode)")
	f.BoolVar(&device, "device", false, "sign in with the device code flow")
	f.StringVar(&key, "key", os.Getenv("WARRENER_ENROLL_KEY"), "machine enrollment key (wek_…)")
	f.StringVar(&name, "name", "", "peer name (machine; default hostname)")
	f.StringSliceVar(&tags, "tags", nil, "tags for this machine (subset of the key's tags)")
	f.StringSliceVar(&routes, "advertise-routes", nil, "subnets this machine routes (CIDR,…)")
	f.StringVar(&routeMode, "route-mode", "masquerade", "masquerade|routed for advertised routes")
	f.BoolVar(&exit, "advertise-exit", false, "offer this machine's uplink as exit node (Linux; an admin approves it)")
	f.StringVar(&exitEgress, "exit-egress", "", "the only interface exit-node traffic may leave through (e.g. a VPN; default: any)")
	f.BoolVar(&reenroll, "reenroll", false, "enroll again even if already enrolled")
	f.DurationVar(&wait, "wait", 20*time.Second, "how long to wait for the tunnel (0 = don't wait)")
	return cmd
}

func deviceUp(ctx context.Context, c *ipc.Client, st *ipc.Status, network string, deviceFlow bool) error {
	if st.Mode == ipc.ModeMachine || st.Mode == ipc.ModeGateway {
		if network != "" {
			return fmt.Errorf("this host is a %s; --network is for devices", st.Mode)
		}
		_, err := c.Up(ctx, ipc.UpRequest{})
		return err
	}
	needLogin := st.Mode != ipc.ModeDevice || st.State == ipc.StateLoggedOut || st.State == ipc.StateExpired ||
		st.State == ipc.StateUnconfigured
	serverChanged := g.server != "" && config.NormalizeServerURL(g.server) != st.ServerURL
	if !needLogin && !serverChanged {
		netID := ""
		if network != "" {
			ns, err := c.Networks(ctx)
			if err != nil {
				return err
			}
			if netID, err = matchNetwork(ns, network); err != nil {
				return err
			}
		}
		_, err := c.Up(ctx, ipc.UpRequest{NetworkID: netID})
		if ipc.IsCode(err, ipc.CodeSessionExpired) || ipc.IsCode(err, ipc.CodeNeedsLogin) {
			needLogin = true
		} else {
			return err
		}
	}
	server := config.NormalizeServerURL(g.server)
	if server == "" {
		server = st.ServerURL
	}
	if server == "" {
		if creds, err := config.LoadCredentials(); err == nil {
			server = creds.ServerURL
		}
	}
	if server == "" {
		return errors.New("no server: use `wrn up --server https://warrener.example`")
	}
	if st.State == ipc.StateExpired {
		fmt.Fprintln(errOut, amber("Your device session has expired."), "Please sign in again.")
	}
	// A dedicated login whose tokens belong to the daemon only: sharing the
	// CLI's refresh token would trip refresh-token reuse detection.
	tok, err := interactiveLogin(ctx, server, deviceFlow)
	if err != nil {
		return err
	}
	netID := ""
	if network != "" {
		var l api.List[ipc.Network]
		if _, err := api.NewAdmin(server, api.StaticToken(tok.AccessToken)).Get(ctx, "/networks?joinable=true", &l); err != nil {
			return err
		}
		if netID, err = matchNetwork(l.Items, network); err != nil {
			return err
		}
	}
	_, err = c.DeviceSession(ctx, ipc.DeviceSessionRequest{ServerURL: server, AccessToken: tok.AccessToken,
		RefreshToken: tok.RefreshToken, NetworkID: netID})
	return err
}

func matchNetwork(ns []ipc.Network, want string) (string, error) {
	var names []string
	for _, n := range ns {
		if n.ID == want || strings.EqualFold(n.Name, want) {
			return n.ID, nil
		}
		names = append(names, n.Name)
	}
	return "", fmt.Errorf("network %q not found or not joinable (available: %s)", want, strings.Join(names, ", "))
}

func waitConnected(ctx context.Context, c *ipc.Client, wait time.Duration) error {
	if wait <= 0 {
		if err := printStatus(ctx, c); err != nil {
			return err
		}
		return notUpError(ctx, c)
	}
	wctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	var last ipc.Status
	_ = c.Watch(wctx, func(s ipc.Status) bool {
		last = s
		return s.State != ipc.StateConnected && s.State != ipc.StateError && s.State != ipc.StateExpired
	})
	if last.State != ipc.StateConnected && !g.json {
		fmt.Fprintln(errOut, amber("Not connected yet"), dim("(state: "+last.State+")"))
	}
	if err := printStatus(ctx, c); err != nil {
		return err
	}
	return notUpError(ctx, c)
}

// notUpError turns a final state that cannot become connected by waiting into an error, so
// `wrn up` never exits 0 without a working (or at least connecting) tunnel.
func notUpError(ctx context.Context, c *ipc.Client) error {
	s, err := c.Status(ctx)
	if err != nil {
		return err
	}
	switch s.State {
	case ipc.StateError, ipc.StateUnconfigured, ipc.StateExpired, ipc.StateLoggedOut:
		msg := s.Error
		if msg == "" {
			msg = strings.ReplaceAll(s.State, "_", " ")
		}
		return fmt.Errorf("not connected (%s): %s", s.State, msg)
	}
	return nil
}

func newDown() *cobra.Command {
	return &cobra.Command{
		Use:   "down",
		Short: "Disconnect (the session is kept; `wrn up` reconnects)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			c := ipc.NewClient(g.socket)
			if _, err := c.Down(cmd.Context()); err != nil {
				return err
			}
			if g.json {
				return printStatus(cmd.Context(), c)
			}
			fmt.Fprintln(out, green("✓"), "Disconnected")
			return nil
		},
	}
}

func newRouteAll() *cobra.Command {
	var via string
	cmd := &cobra.Command{
		Use:   "route-all [on|off]",
		Short: "Route all traffic through Warrener (if a policy allows internet access)",
		Long: "Sends all traffic of this device through the gateway, not only the overlay. It takes effect while a policy\n" +
			"lets this device reach the internet; the local network stays reachable. With --via the traffic leaves\n" +
			"through an exit profile (exit nodes chosen by service) instead of the gateway's uplink. The choice is kept\n" +
			"across restarts and sessions. Without an argument it shows the current state and the offered profiles.",
		Example:   "  wrn route-all on\n  wrn route-all on --via web-via-cobalt\n  wrn route-all on --via gateway\n  wrn route-all off",
		Args:      cobra.MaximumNArgs(1),
		ValidArgs: []string{"on", "off"},
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			c := ipc.NewClient(g.socket)
			s, err := c.Status(ctx)
			if err != nil {
				return daemonDown(err)
			}
			if len(args) > 0 || cmd.Flags().Changed("via") {
				req := ipc.RouteAllRequest{Enabled: s.RouteAll}
				if len(args) > 0 {
					switch args[0] {
					case "on", "true", "yes":
						req.Enabled = true
					case "off", "false", "no":
						req.Enabled = false
					default:
						return fmt.Errorf("expected on or off, got %q", args[0])
					}
				}
				if cmd.Flags().Changed("via") {
					id, err := exitProfileID(s, via)
					if err != nil {
						return err
					}
					req.ExitProfile = &id
				}
				if s, err = c.SetRouteAll(ctx, req); err != nil {
					return err
				}
			}
			if g.json {
				return printJSON(s)
			}
			fmt.Fprintln(out, routeAllLine(s))
			if len(s.ExitProfiles) > 0 {
				fmt.Fprintln(out, dim("Ways out (--via):"))
				mark := func(on bool) string {
					if on {
						return green("●")
					}
					return dim("○")
				}
				gw := "gateway"
				if !s.InternetAllowed {
					gw += dim(" (not allowed)")
				}
				fmt.Fprintf(out, "  %s %s\n", mark(s.ExitProfile == ""), gw)
				for _, p := range s.ExitProfiles {
					line := p.Name
					if p.Description != "" {
						line += dim("  " + p.Description)
					}
					fmt.Fprintf(out, "  %s %s\n", mark(s.ExitProfile == p.ID), line)
				}
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&via, "via", "", "way out: gateway, or the name or id of an exit profile")
	return cmd
}

// exitProfileID resolves --via: "gateway" (or "") is the gateway's uplink, else a profile name or id the map offers.
func exitProfileID(s *ipc.Status, via string) (string, error) {
	if via == "" || via == "gateway" {
		return "", nil
	}
	var names []string
	for _, p := range s.ExitProfiles {
		if p.ID == via || strings.EqualFold(p.Name, via) {
			return p.ID, nil
		}
		names = append(names, p.Name)
	}
	if via == s.ExitProfile {
		return via, nil
	}
	if len(names) == 0 {
		return "", fmt.Errorf("no exit profile %q: none is offered to this device", via)
	}
	return "", fmt.Errorf("no exit profile %q (offered: %s)", via, strings.Join(names, ", "))
}

// exitProfileName names the chosen way out.
func exitProfileName(s *ipc.Status) string {
	if s.ExitProfile == "" {
		return "the gateway"
	}
	for _, p := range s.ExitProfiles {
		if p.ID == s.ExitProfile {
			return p.Name
		}
	}
	return "an exit profile that is no longer offered"
}

// routeAllLine describes the route-all state for humans.
func routeAllLine(s *ipc.Status) string {
	switch {
	case !s.RouteAll:
		return dim("○") + " Only Warrener networks go through the tunnel"
	case s.RouteAllActive && s.ExitProfile != "":
		return green("✓") + " All traffic goes through Warrener, via " + exitProfileName(s)
	case s.RouteAllActive:
		return green("✓") + " All traffic goes through Warrener"
	case !s.RouteAllAllowed && s.Peer != nil && s.ExitProfile != "":
		return amber("◌") + " Route all traffic is on, but " + exitProfileName(s) + " is not offered to this device"
	case !s.RouteAllAllowed && s.Peer != nil:
		return amber("◌") + " Route all traffic is on, but no policy lets this device reach the internet"
	case s.ExitProfile != "" && s.Peer != nil:
		return amber("◌") + " Route all traffic is on; switching to " + exitProfileName(s) + " …"
	default:
		return amber("◌") + " Route all traffic is on; it takes effect once connected"
	}
}

func newStatus() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show connection state, addresses, gateway and session",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return printStatus(cmd.Context(), ipc.NewClient(g.socket))
		},
	}
}

func printStatus(ctx context.Context, c *ipc.Client) error {
	s, err := c.Status(ctx)
	if err != nil {
		return err
	}
	if g.json {
		return printJSON(s)
	}
	state := s.State
	switch s.State {
	case ipc.StateConnected:
		state = green("● connected")
	case ipc.StateConnecting:
		state = amber("◌ connecting")
	case ipc.StateError:
		state = red("✕ error")
	case ipc.StateExpired:
		state = amber("◌ session expired")
	default:
		state = dim("○ " + strings.ReplaceAll(s.State, "_", " "))
	}
	pairs := []string{"State", state, "Mode", s.Mode, "Server", s.ServerURL}
	if s.Instance != "" && s.Instance != "default" {
		pairs = append(pairs, "Instance", s.Instance+dim(" ("+s.Interface+")"))
	}
	if s.Network != nil {
		pairs = append(pairs, "Network", orDash(s.Network.Name)+dim(" "+s.Network.ID))
	}
	if p := s.Peer; p != nil {
		pairs = append(pairs, "Peer", p.Name, "Addresses", strings.TrimSpace(p.IPv4+"  "+p.IPv6), "DNS name", p.DNSName)
	}
	if gw := s.Gateway; gw != nil {
		hs := "never"
		if gw.LastHandshake != nil {
			hs = agoTime(*gw.LastHandshake)
		}
		pairs = append(pairs, "Gateway", gw.Endpoint, "Handshake", hs,
			"Traffic", fmt.Sprintf("↓ %s  ↑ %s", bytesHuman(gw.RxBytes), bytesHuman(gw.TxBytes)))
	}
	if s.Mode != ipc.ModeGateway && (s.RouteAll || s.InternetAllowed || len(s.ExitProfiles) > 0) {
		v := "off" + dim(" (internet allowed: wrn route-all on)")
		switch {
		case s.RouteAllActive && s.ExitProfile != "":
			v = green("all traffic") + " via " + exitProfileName(s)
		case s.RouteAllActive:
			v = green("all traffic")
		case s.RouteAll && !s.RouteAllAllowed:
			v = amber("on, not allowed by policy")
		case s.RouteAll:
			v = amber("on, not active")
		}
		pairs = append(pairs, "Route all", v)
	}
	if x := s.ExitNode; x != nil {
		v := x.Status
		switch x.Status {
		case "approved":
			v = green("approved")
		case "", "pending":
			v = amber("pending approval")
		default:
			v = red(x.Status)
		}
		egress := "any interface"
		if x.Egress != "" {
			egress = x.Egress
		}
		if x.EgressUp != nil {
			if *x.EgressUp {
				egress += " " + green("up")
			} else {
				egress += " " + red("down")
			}
		}
		pairs = append(pairs, "Exit node", v+dim("  egress ")+egress)
	}
	if s.ExpiresAt != nil {
		left := time.Until(*s.ExpiresAt)
		v := "expired"
		if left > 0 {
			v = human(left) + " left" + dim(" (until "+s.ExpiresAt.Local().Format("Mon 15:04")+")")
		}
		pairs = append(pairs, "Session", v)
	}
	if s.Error != "" {
		pairs = append(pairs, "Error", red(s.Error))
	}
	pairs = append(pairs, "Version", s.Version)
	kv(pairs...)
	return nil
}

func newDaemon() *cobra.Command {
	var opt daemon.Options
	var logLevel string
	var dnsUpstream string
	cmd := &cobra.Command{
		Use:   "daemon",
		Short: "Run the agent (root; systemd service / Windows service) — add --gateway for the hub",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var lvl slog.Level
			if err := lvl.UnmarshalText([]byte(logLevel)); err != nil {
				return err
			}
			opt.ServerURL = config.NormalizeServerURL(g.server)
			opt.Socket = g.socket
			opt.Instance = g.inst
			if opt.StateDir == "" {
				opt.StateDir = g.inst.StateDir()
			}
			return runDaemon(cmd.Context(), lvl, func(ctx context.Context, log *slog.Logger) error {
				slog.SetDefault(log)
				if !isAdmin() {
					log.Warn("wrn daemon normally runs as " + adminHint)
				}
				deps, cleanup, err := platformDeps(log, &opt, dnsUpstream)
				if err != nil {
					return err
				}
				defer cleanup()
				return daemon.New(opt, log, deps).Run(ctx)
			}, opt.StateDir)
		},
	}
	f := cmd.Flags()
	f.BoolVar(&opt.Gateway, "gateway", false, "run as gateway (hub: peers, nftables, DNS)")
	f.StringVar(&opt.NetmapFile, "netmap-file", "", "apply a static PeerMap/GatewayMap JSON file instead of polling the server (testing)")
	f.StringVar(&opt.StateDir, "state-dir", "", "state directory (default: the instance's, from $WARRENER_STATE_DIR or /var/lib/warrener)")
	f.StringVar(&opt.SocketGroup, "socket-group", defaultSocketGroup, "group allowed to use the socket")
	f.BoolVar(&opt.AcceptLocalOverlap, "accept-local-overlap", false, "route allowedIPs even if they overlap a local subnet")
	f.StringVar(&opt.PrivateKeyFile, "private-key-file", "", "use this WireGuard private key (testing)")
	f.BoolVar(&opt.ForceUserspace, "userspace", os.Getenv("WARRENER_WG_USERSPACE") == "1", "use userspace wireguard-go even if the kernel module exists")
	f.StringVar(&opt.EnrollKey, "key", os.Getenv("WARRENER_ENROLL_KEY"), "gateway enrollment key (wgk_…) for the first start")
	f.StringVar(&opt.Endpoint, "endpoint", os.Getenv("WARRENER_ENDPOINT"), "public endpoint host:port of the gateway")
	f.IntVar(&opt.ListenPort, "listen-port", 51820, "gateway WireGuard listen port")
	f.StringVar(&opt.Name, "name", "", "gateway name")
	f.IntVar(&opt.DNSPort, "dns-port", 53, "gateway DNS port")
	f.StringVar(&dnsUpstream, "resolv-conf", "", "resolv.conf for upstream DNS (default /etc/resolv.conf)")
	f.StringVar(&logLevel, "log-level", envOr("WARRENER_LOG_LEVEL", "info"), "debug|info|warn|error")
	return cmd
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
