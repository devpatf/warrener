package update

import (
	"context"
	"syscall"

	"golang.org/x/sys/windows"
)

// Formats: the NSIS installer.
func Formats() []string { return []string{"exe"} }

// CanInstall: the installer updates app and service in place (one UAC prompt).
func CanInstall(format string) bool { return format == "exe" }

// Install starts the installer elevated and silent; /RUN makes it start Warrener again afterwards.
// It returns once the installer runs; the installer itself closes this app.
func Install(_ context.Context, path, _ string) error {
	verb, _ := syscall.UTF16PtrFromString("runas")
	file, _ := syscall.UTF16PtrFromString(path)
	args, _ := syscall.UTF16PtrFromString("/S /RUN")
	return windows.ShellExecute(0, verb, file, args, nil, windows.SW_SHOWNORMAL)
}

// Relaunch is done by the installer (/RUN).
func Relaunch() error { return nil }
