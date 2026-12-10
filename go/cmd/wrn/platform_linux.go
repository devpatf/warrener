package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/daemon"
	"github.com/devpatf/warrener/go/internal/dns"
	"github.com/devpatf/warrener/go/internal/fwcompat"
	"github.com/devpatf/warrener/go/internal/nft"
	"github.com/devpatf/warrener/go/internal/resolved"
	"github.com/devpatf/warrener/go/internal/router"
	"github.com/devpatf/warrener/go/internal/wg"
)

const adminHint = "root (sudo wrn …)"

const defaultSocketGroup = "warrener"

func isAdmin() bool { return os.Geteuid() == 0 }

func daemonDownHint(unit string) string {
	return fmt.Sprintf("is the daemon running? `systemctl status %s`; start it with `sudo systemctl enable --now %s`", unit, unit)
}

// runDaemon runs the daemon in the foreground (systemd), logging to stderr.
func runDaemon(ctx context.Context, lvl slog.Level, run func(context.Context, *slog.Logger) error, _ string) error {
	return run(ctx, slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl})))
}

// platformDeps: netlink/wgctrl (kernel WireGuard, userspace fallback), nftables, systemd-resolved;
// the gateway adds its DNS server.
func platformDeps(log *slog.Logger, opt *daemon.Options, dnsUpstream string) (daemon.Deps, func(), error) {
	host := wg.NewLinuxHost(log)
	host.ForceUserspace = opt.ForceUserspace
	deps := daemon.Deps{
		Host:     host,
		NFT:      nft.Exec{},
		Sysctl:   router.ProcSysctl{},
		Resolved: resolved.NewManager(),
		IPTables: fwcompat.Exec{},
	}
	if opt.Gateway {
		srv := dns.NewServer(log)
		if opt.DNSPort != 0 {
			srv.Port = opt.DNSPort
		}
		if dnsUpstream != "" {
			srv.ResolvConf = dnsUpstream
		}
		deps.DNS = srv
		deps.Resolved = nil
	} else {
		// An exit node answers DNS on its transfer addresses with the host's resolvers (contracts §4 Exit node).
		deps.ExitDNS = dns.NewServer(log)
		// The daemon's own connections to the server never go through its tunnel: with all traffic routed through
		// it they would otherwise depend on the gateway (and fail where the server is not reachable from there).
		wg.MarkDefaultTransport(wg.FullTunnelMark(opt.Instance.Interface()))
	}
	return deps, host.Close, nil
}

func platformCommands() []*cobra.Command { return nil }
