package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/spf13/cobra"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"github.com/devpatf/warrener/go/internal/daemon"
	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/internal/nrpt"
	"github.com/devpatf/warrener/go/internal/state"
	"github.com/devpatf/warrener/go/internal/wg"
)

// On Windows `wrn daemon` runs as the service "Warrener" (instance: "Warrener-<name>", LocalSystem),
// registered by `wrn service install` (the installer does that). Devices are supported; the gateway
// and subnet routing (nftables, forwarding) are Linux-only.

const adminHint = "an administrator (run it from an elevated terminal)"

// defaultSocketGroup is unused on Windows (the pipe has its own ACL).
const defaultSocketGroup = ""

func isAdmin() bool { return windows.GetCurrentProcessToken().IsElevated() }

func daemonDownHint(unit string) string {
	return fmt.Sprintf("is the Warrener service running? Check it in services.msc or with `sc query %s`; start it with `wrn service start` (elevated) or reinstall Warrener", unit)
}

// errNoRouting: machines on Windows cannot route advertised subnets (contracts §5, Windows).
var errNoRouting = errors.New("subnet routing is not supported on Windows")

type noNFT struct{}

func (noNFT) Apply(context.Context, string) error                   { return errNoRouting }
func (noNFT) ListTableJSON(context.Context, string) ([]byte, error) { return nil, nil }

type noSysctl struct{}

func (noSysctl) Get(string) (string, error) { return "", errNoRouting }
func (noSysctl) Set(string, string) error   { return errNoRouting }

// platformDeps: wireguard-go on Wintun, IP Helper API, NRPT split DNS.
func platformDeps(log *slog.Logger, opt *daemon.Options, _ string) (daemon.Deps, func(), error) {
	if opt.Gateway {
		return daemon.Deps{}, nil, errors.New("the gateway runs on Linux only")
	}
	host := wg.NewWindowsHost(log)
	split := nrpt.NewManager(log)
	iface := opt.Instance.Interface()
	// Rules a crashed daemon left behind would send the zone to a resolver behind a tunnel that is gone.
	if err := split.Revert(context.Background(), iface); err != nil {
		log.Warn("remove stale NRPT rules", "err", err)
	}
	deps := daemon.Deps{Host: host, NFT: noNFT{}, Sysctl: noSysctl{}, Resolved: split}
	cleanup := func() {
		// The adapter disappears with the process; the DNS rules would not.
		if err := split.Revert(context.Background(), iface); err != nil {
			log.Warn("remove NRPT rules", "err", err)
		}
		host.Close()
	}
	return deps, cleanup, nil
}

// runDaemon runs the daemon under the service control manager (logging to <state dir>\wrn.log) or,
// started from a terminal, in the foreground with logs on stderr.
func runDaemon(ctx context.Context, lvl slog.Level, run func(context.Context, *slog.Logger) error, stateDir string) error {
	isSvc, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if !isSvc {
		return run(ctx, slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl})))
	}
	var w io.Writer = io.Discard
	if f, err := openServiceLog(stateDir); err == nil {
		defer f.Close()
		w = f
	}
	log := slog.New(slog.NewTextHandler(w, &slog.HandlerOptions{Level: lvl}))
	return svc.Run(g.inst.Unit(), &service{run: func(ctx context.Context) error { return run(ctx, log) }, log: log})
}

const maxLogSize = 10 << 20

// openServiceLog appends to wrn.log in the (secured) state directory, keeping one rotated wrn.log.1.
func openServiceLog(dir string) (*os.File, error) {
	if err := state.SecureDir(dir); err != nil {
		return nil, err
	}
	p := filepath.Join(dir, "wrn.log")
	if fi, err := os.Stat(p); err == nil && fi.Size() > maxLogSize {
		_ = os.Rename(p, p+".1")
	}
	return os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
}

// service adapts the daemon to the service control manager.
type service struct {
	run func(context.Context) error
	log *slog.Logger
}

func (s *service) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.run(ctx) }()
	const accepts = svc.AcceptStop | svc.AcceptShutdown
	status <- svc.Status{State: svc.Running, Accepts: accepts}
	for {
		select {
		case err := <-done:
			if err != nil {
				s.log.Error("wrn daemon failed", "err", err)
				return true, 1 // service-specific error: the recovery actions restart it
			}
			return false, 0
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending, WaitHint: 20000}
				cancel()
				select {
				case err := <-done:
					if err != nil {
						s.log.Error("wrn daemon stopped with an error", "err", err)
					}
				case <-time.After(18 * time.Second):
					s.log.Warn("wrn daemon did not stop in time")
				}
				return false, 0
			}
		}
	}
}

func platformCommands() []*cobra.Command { return []*cobra.Command{newService()} }

func newService() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "service",
		Short: "Install, remove, start or stop the Warrener Windows service (elevated)",
		Example: `  wrn service install                  # what the installer does
  wrn --instance work service install  # a second installation: service "Warrener-work"
  wrn service stop`,
	}
	run := func(use, short string, fn func(m *mgr.Mgr, in instance.Instance) error) *cobra.Command {
		return &cobra.Command{Use: use, Short: short, Args: cobra.NoArgs, RunE: func(*cobra.Command, []string) error {
			if !isAdmin() {
				return errors.New("managing the service requires " + adminHint)
			}
			m, err := mgr.Connect()
			if err != nil {
				return err
			}
			defer m.Disconnect()
			return fn(m, g.inst)
		}}
	}
	cmd.AddCommand(
		run("install", "Register the service (auto start, restart on failure) and start it", installService),
		run("uninstall", "Stop and remove the service (the tunnel goes down, the state stays)", uninstallService),
		run("start", "Start the service", startService),
		run("stop", "Stop the service (the tunnel goes down)", func(m *mgr.Mgr, in instance.Instance) error { return stopService(m, in.Unit()) }),
	)
	return cmd
}

func serviceConfig(in instance.Instance) mgr.Config {
	display := "Warrener"
	if !in.IsDefault() {
		display += " (" + in.Name + ")"
	}
	return mgr.Config{
		DisplayName:  display,
		Description:  "Warrener agent: keeps this device's WireGuard tunnel, DNS and session up to date.",
		StartType:    mgr.StartAutomatic,
		ServiceType:  windows.SERVICE_WIN32_OWN_PROCESS,
		ErrorControl: mgr.ErrorNormal,
		Dependencies: []string{"Nsi", "TcpIp"},
		SidType:      windows.SERVICE_SID_TYPE_UNRESTRICTED,
	}
}

func installService(m *mgr.Mgr, in instance.Instance) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	args := []string{"daemon"}
	if !in.IsDefault() {
		args = append(args, "--instance", in.Name)
	}
	name := in.Unit()
	cfg := serviceConfig(in)
	s, err := m.OpenService(name)
	if err == nil {
		// Reinstall/upgrade: point the existing service at this binary.
		old, err := s.Config()
		if err != nil {
			s.Close()
			return err
		}
		cfg.BinaryPathName = quoteCommandLine(exe, args)
		cfg.ServiceStartName = old.ServiceStartName
		if err := s.UpdateConfig(cfg); err != nil {
			s.Close()
			return fmt.Errorf("update service %s: %w", name, err)
		}
	} else {
		s, err = m.CreateService(name, exe, cfg, args...)
		if err != nil {
			return fmt.Errorf("create service %s: %w", name, err)
		}
	}
	defer s.Close()
	err = s.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 30 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 2 * time.Minute},
	}, uint32((24 * time.Hour).Seconds()))
	if err != nil {
		fmt.Fprintln(errOut, "warning: setting the recovery actions failed:", err)
	}
	if err := s.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		fmt.Fprintln(errOut, "warning:", err)
	}
	fmt.Fprintf(errOut, "%s Service %s installed\n", green("✓"), bold(name))
	return startService(m, in)
}

func uninstallService(m *mgr.Mgr, in instance.Instance) error {
	name := in.Unit()
	s, err := m.OpenService(name)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return nil
		}
		return err
	}
	_ = stopService(m, name)
	err = s.Delete()
	s.Close()
	if err != nil && !errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
		return fmt.Errorf("delete service %s: %w", name, err)
	}
	fmt.Fprintf(errOut, "%s Service %s removed\n", green("✓"), bold(name))
	return nil
}

func startService(m *mgr.Mgr, in instance.Instance) error {
	name := in.Unit()
	s, err := m.OpenService(name)
	if err != nil {
		return err
	}
	defer s.Close()
	if st, err := s.Query(); err == nil && st.State == svc.Running {
		return nil
	}
	if err := s.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		return fmt.Errorf("start service %s: %w", name, err)
	}
	if err := waitState(s, svc.Running, 20*time.Second); err != nil {
		return fmt.Errorf("%w (see %s)", err, filepath.Join(in.StateDir(), "wrn.log"))
	}
	return nil
}

func stopService(m *mgr.Mgr, name string) error {
	s, err := m.OpenService(name)
	if err != nil {
		return err
	}
	defer s.Close()
	st, err := s.Query()
	if err != nil {
		return err
	}
	if st.State == svc.Stopped {
		return nil
	}
	if _, err := s.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return fmt.Errorf("stop service %s: %w", name, err)
	}
	return waitState(s, svc.Stopped, 30*time.Second)
}

func waitState(s *mgr.Service, want svc.State, timeout time.Duration) error {
	start := time.Now()
	for {
		st, err := s.Query()
		if err != nil {
			return err
		}
		if st.State == want {
			return nil
		}
		if want == svc.Running && st.State == svc.Stopped && time.Since(start) > 2*time.Second {
			return fmt.Errorf("service %s stopped right after starting", s.Name)
		}
		if time.Since(start) > timeout {
			return fmt.Errorf("service %s did not reach state %d within %s", s.Name, want, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

// quoteCommandLine builds the service's ImagePath like mgr.CreateService does.
func quoteCommandLine(exe string, args []string) string {
	s := windows.EscapeArg(exe)
	for _, a := range args {
		s += " " + windows.EscapeArg(a)
	}
	return s
}
