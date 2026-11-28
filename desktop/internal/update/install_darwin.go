package update

import (
	"context"
	"os/exec"
)

// Formats: the installer package (universal: arm64 + amd64).
func Formats() []string { return []string{"pkg"} }

// CanInstall: the package opens in Installer, which asks for an administrator and restarts the service;
// its postinstall script starts Warrener again.
func CanInstall(format string) bool { return format == "pkg" }

// Install opens the package in Installer and returns; the app quits so Installer can replace it.
func Install(ctx context.Context, path, _ string) error {
	return exec.CommandContext(ctx, "/usr/bin/open", path).Run()
}

// Relaunch is done by the package's postinstall script.
func Relaunch() error { return nil }
