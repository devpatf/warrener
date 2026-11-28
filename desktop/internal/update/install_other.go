//go:build !linux && !windows && !darwin

package update

import (
	"context"
	"errors"
)

func Formats() []string      { return nil }
func CanInstall(string) bool { return false }
func Install(context.Context, string, string) error {
	return errors.New("updates are not supported here")
}
func Relaunch() error { return nil }
