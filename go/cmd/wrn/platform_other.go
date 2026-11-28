//go:build !linux && !windows && !darwin

package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"runtime"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/daemon"
)

// The CLI (admin commands, status) builds here; the agent runs on Linux and Windows only.

const adminHint = "root (sudo wrn …)"

const defaultSocketGroup = "warrener"

func isAdmin() bool { return os.Geteuid() == 0 }

func daemonDownHint(string) string { return "the Warrener agent runs on Linux and Windows" }

func runDaemon(ctx context.Context, lvl slog.Level, run func(context.Context, *slog.Logger) error, _ string) error {
	return run(ctx, slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl})))
}

func platformDeps(*slog.Logger, *daemon.Options, string) (daemon.Deps, func(), error) {
	return daemon.Deps{}, func() {}, errors.New("wrn daemon is not supported on " + runtime.GOOS)
}

func platformCommands() []*cobra.Command { return nil }
