//go:build windows

package daemon

import (
	"fmt"
	"math/rand/v2"
	"testing"

	"golang.zx2c4.com/wireguard/ipc/namedpipe"
)

func testSocket(t *testing.T, _ string) string {
	t.Helper()
	return fmt.Sprintf(`\\.\pipe\warrener-test-%d`, rand.Uint64())
}

// requirePipes skips IPC tests where named pipes cannot be created the way wireguard-go does it
// (Wine lacks NtCreateNamedPipeFile relative to the pipe directory).
func requirePipes(t *testing.T) {
	t.Helper()
	l, err := namedpipe.Listen(testSocket(t, ""))
	if err != nil {
		t.Skipf("named pipes unavailable here (Wine?): %v", err)
	}
	l.Close()
}
