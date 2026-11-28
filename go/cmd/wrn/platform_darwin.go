package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/daemon"
	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/internal/macresolver"
	"github.com/devpatf/warrener/go/internal/wg"
)

// On macOS `wrn daemon` runs as the LaunchDaemon dev.farnkopf.warrener.wrn (root), registered by
// `wrn service install` (the installer package does that). Devices are supported; the gateway and subnet routing
// are Linux-only.

const adminHint = "root (sudo wrn …)"

// defaultSocketGroup: every local user is in "staff", so Warrener for macOS works for whoever is signed in
// (like the interactive users on Windows).
const defaultSocketGroup = "staff"

func isAdmin() bool { return os.Geteuid() == 0 }

func daemonDownHint(unit string) string {
	return fmt.Sprintf("is the Warrener service running? `sudo launchctl print system/%s`; start it with `sudo wrn service start` or reinstall Warrener", unit)
}

var errNoRouting = errors.New("subnet routing is not supported on macOS")

type noNFT struct{}

func (noNFT) Apply(context.Context, string) error                   { return errNoRouting }
func (noNFT) ListTableJSON(context.Context, string) ([]byte, error) { return nil, nil }

type noSysctl struct{}

func (noSysctl) Get(string) (string, error) { return "", errNoRouting }
func (noSysctl) Set(string, string) error   { return errNoRouting }

func flushDNSCache() {
	_ = exec.Command("/usr/bin/dscacheutil", "-flushcache").Run()
	_ = exec.Command("/usr/bin/killall", "-HUP", "mDNSResponder").Run()
}

// platformDeps: wireguard-go on utun, ifconfig/route, /etc/resolver split DNS.
func platformDeps(log *slog.Logger, opt *daemon.Options, _ string) (daemon.Deps, func(), error) {
	if opt.Gateway {
		return daemon.Deps{}, nil, errors.New("the gateway runs on Linux only")
	}
	host := wg.NewDarwinHost(log)
	split := macresolver.NewManager(flushDNSCache)
	iface := opt.Instance.Interface()
	// Resolver files a crashed daemon left behind would send the zone to a resolver behind a tunnel that is gone.
	if err := split.Revert(context.Background(), iface); err != nil {
		log.Warn("remove stale resolver files", "err", err)
	}
	deps := daemon.Deps{Host: host, NFT: noNFT{}, Sysctl: noSysctl{}, Resolved: split}
	cleanup := func() {
		if err := split.Revert(context.Background(), iface); err != nil {
			log.Warn("remove resolver files", "err", err)
		}
		host.Close()
	}
	return deps, cleanup, nil
}

// runDaemon runs in the foreground; launchd writes stderr to the log file of the plist.
func runDaemon(ctx context.Context, lvl slog.Level, run func(context.Context, *slog.Logger) error, _ string) error {
	return run(ctx, slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl})))
}

func platformCommands() []*cobra.Command { return []*cobra.Command{newService()} }

func plistPath(in instance.Instance) string { return "/Library/LaunchDaemons/" + in.Unit() + ".plist" }

func logPath(in instance.Instance) string {
	if in.IsDefault() {
		return "/Library/Logs/Warrener/wrn.log"
	}
	return "/Library/Logs/Warrener/wrn-" + in.Name + ".log"
}

func launchctl(args ...string) error {
	out, err := exec.Command("/bin/launchctl", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("launchctl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func loaded(in instance.Instance) bool {
	return exec.Command("/bin/launchctl", "print", "system/"+in.Unit()).Run() == nil
}

func newService() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "service",
		Short: "Install, remove, start or stop the Warrener LaunchDaemon (sudo)",
		Example: `  sudo wrn service install                  # what the installer package does
  sudo wrn --instance work service install  # a second installation
  sudo wrn service stop`,
	}
	run := func(use, short string, fn func(in instance.Instance) error) *cobra.Command {
		return &cobra.Command{Use: use, Short: short, Args: cobra.NoArgs, RunE: func(*cobra.Command, []string) error {
			if !isAdmin() {
				return errors.New("managing the service requires " + adminHint)
			}
			return fn(g.inst)
		}}
	}
	cmd.AddCommand(
		run("install", "Write the LaunchDaemon (start at boot, restart on exit) and start it", installService),
		run("uninstall", "Stop and remove the LaunchDaemon (the tunnel goes down, the state stays)", uninstallService),
		run("start", "Start the service", func(in instance.Instance) error {
			if !loaded(in) {
				return launchctl("bootstrap", "system", plistPath(in))
			}
			return launchctl("kickstart", "system/"+in.Unit())
		}),
		run("stop", "Stop the service until the next start or boot (the tunnel goes down)", func(in instance.Instance) error {
			if !loaded(in) {
				return nil
			}
			return launchctl("bootout", "system/"+in.Unit())
		}),
	)
	return cmd
}

func installService(in instance.Instance) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if exe, err = filepath.EvalSymlinks(exe); err != nil {
		return err
	}
	args := []string{"daemon"}
	if !in.IsDefault() {
		args = append(args, "--instance", in.Name)
	}
	if err := os.MkdirAll(filepath.Dir(logPath(in)), 0o755); err != nil {
		return err
	}
	if loaded(in) { // reinstall/upgrade: reload with the new binary
		_ = launchctl("bootout", "system/"+in.Unit())
	}
	if err := os.WriteFile(plistPath(in), []byte(launchdPlist(in.Unit(), exe, args, logPath(in))), 0o644); err != nil {
		return err
	}
	if err := launchctl("bootstrap", "system", plistPath(in)); err != nil {
		return err
	}
	_ = launchctl("enable", "system/"+in.Unit())
	fmt.Fprintf(errOut, "%s Service %s installed (log %s)\n", green("✓"), bold(in.Unit()), logPath(in))
	return nil
}

func uninstallService(in instance.Instance) error {
	if loaded(in) {
		if err := launchctl("bootout", "system/"+in.Unit()); err != nil {
			return err
		}
	}
	if err := os.Remove(plistPath(in)); err != nil && !os.IsNotExist(err) {
		return err
	}
	fmt.Fprintf(errOut, "%s Service %s removed\n", green("✓"), bold(in.Unit()))
	return nil
}
