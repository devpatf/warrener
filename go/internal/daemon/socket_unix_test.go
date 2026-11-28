//go:build !windows

package daemon

import (
	"path/filepath"
	"testing"
)

func testSocket(t *testing.T, dir string) string {
	t.Helper()
	return filepath.Join(dir, "wrn.sock")
}

func requirePipes(*testing.T) {}
