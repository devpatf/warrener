package update

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
)

// Formats: the package format this system installs (dpkg or rpm based).
func Formats() []string {
	switch {
	case has("dpkg"):
		return []string{"deb"}
	case has("rpm"):
		return []string{"rpm"}
	}
	return nil
}

// CanInstall: one-click installs go through pkexec (a polkit password prompt); without it the
// package is only downloaded for the user.
func CanInstall(format string) bool {
	if !has("pkexec") {
		return false
	}
	switch format {
	case "deb":
		return has("apt-get")
	case "rpm":
		return has("dnf") || has("zypper")
	}
	return false
}

// Install installs the package as root through pkexec and waits for it.
func Install(ctx context.Context, path, format string) error {
	var args []string
	switch {
	case format == "deb" && has("apt-get"):
		args = []string{"apt-get", "install", "-y", "--no-install-recommends", path}
	case format == "rpm" && has("dnf"):
		args = []string{"dnf", "install", "-y", path}
	case format == "rpm" && has("zypper"):
		args = []string{"zypper", "--non-interactive", "install", "--allow-unsigned-rpm", path}
	default:
		return errors.New("no package manager for " + format)
	}
	out, err := exec.CommandContext(ctx, "pkexec", args...).CombinedOutput()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && (ee.ExitCode() == 126 || ee.ExitCode() == 127) {
			return errors.New("the update was not authorised")
		}
		return fmt.Errorf("%w: %s", err, lastLine(string(out)))
	}
	return nil
}

// Relaunch starts the (new) binary again a moment after this process quit.
func Relaunch() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe = strings.TrimSuffix(exe, " (deleted)") // the package replaced the running binary
	cmd := exec.Command("/bin/sh", "-c", `sleep 2; exec "$0"`, exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd.Start()
}

func has(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return lines[len(lines)-1]
}
