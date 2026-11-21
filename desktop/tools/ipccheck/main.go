// Command ipccheck drives a REAL `wrn daemon` through Warrener Desktop's own IPC client
// (desktop/internal/ipc) to prove wire compatibility with docs/contracts.md §5 — the desktop
// keeps its own client instead of importing go/pkg/ipc so it builds independently.
//
//	CGO_ENABLED=0 ../scripts/go build -o build/ipccheck ./tools/ipccheck   (from desktop/)
//	ipccheck -socket /run/warrener/wrn.sock [-cycle]
//
// It reads /v1/status, /v1/networks, /v1/resources and /v1/watch, and with -cycle performs
// down → (status disconnected) → up → (status connecting/connected). Exits non-zero on mismatch.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/devpatf/warrener/desktop/internal/ipc"
)

var failed bool

func check(name string, ok bool, detail any) {
	mark := "PASS"
	if !ok {
		mark, failed = "FAIL", true
	}
	b, _ := json.Marshal(detail)
	fmt.Printf("%s  %s  %s\n", mark, name, b)
}

func main() {
	socket := flag.String("socket", ipc.SocketPath(), "daemon socket")
	cycle := flag.Bool("cycle", false, "also run down → up")
	flag.Parse()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	c := ipc.New(*socket)

	st, err := c.Status(ctx)
	check("GET /v1/status decodes", err == nil && st.State != "" && st.Version != "", st)
	if err != nil {
		os.Exit(1)
	}
	known := map[ipc.State]bool{ipc.StateUnconfigured: true, ipc.StateLoggedOut: true, ipc.StateConnecting: true,
		ipc.StateDisconnected: true, ipc.StateConnected: true, ipc.StateExpired: true, ipc.StateError: true}
	check("state is a contract state", known[st.State], st.State)
	if st.State == ipc.StateConnected {
		check("connected status has peer, network, gateway", st.Peer != nil && st.Peer.IPv4 != "" && st.Network != nil && st.Gateway != nil, st)
		if st.Mode == "device" {
			check("device status has expiresAt", st.ExpiresAt != nil, st.ExpiresAt)
		}
	}
	if st.Mode == "device" && st.State == ipc.StateConnected {
		ns, err := c.Networks(ctx)
		check("GET /v1/networks decodes", err == nil && len(ns) > 0, ns)
		rs, err := c.Resources(ctx)
		check("GET /v1/resources decodes", err == nil, rs)
	}

	wctx, wcancel := context.WithTimeout(ctx, 5*time.Second)
	var first *ipc.Status
	_ = c.Watch(wctx, func(s ipc.Status) {
		if first == nil {
			first = &s
			wcancel()
		}
	})
	wcancel()
	check("GET /v1/watch streams status objects", first != nil && first.State == st.State, first)

	if *cycle {
		err := c.Down(ctx)
		after, _ := c.Status(ctx)
		check("POST /v1/down → disconnected", err == nil && after != nil && after.State == ipc.StateDisconnected, after)
		err = c.Up(ctx, "")
		deadline := time.Now().Add(60 * time.Second)
		for time.Now().Before(deadline) {
			if after, _ = c.Status(ctx); after != nil && after.State == ipc.StateConnected {
				break
			}
			time.Sleep(2 * time.Second)
		}
		check("POST /v1/up → connected again", err == nil && after != nil && after.State == ipc.StateConnected, after)
	}
	if failed {
		os.Exit(1)
	}
}
