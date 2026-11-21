package nft

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// Runner executes nft. The real one shells out to nft(8); tests use a fake.
type Runner interface {
	// Apply runs `nft -f -` with script on stdin (one atomic transaction).
	Apply(ctx context.Context, script string) error
	// ListTableJSON returns `nft -j list table inet <table>` (nil if absent).
	ListTableJSON(ctx context.Context, table string) ([]byte, error)
}

// Exec runs the nft binary.
type Exec struct {
	Path string // default "nft"
}

func (e Exec) bin() string {
	if e.Path != "" {
		return e.Path
	}
	return "nft"
}

// Apply implements Runner.
func (e Exec) Apply(ctx context.Context, script string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, e.bin(), "-f", "-")
	cmd.Stdin = strings.NewReader(script)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("nft -f -: %w: %s", err, strings.TrimSpace(out.String()))
	}
	return nil
}

// ListTableJSON implements Runner.
func (e Exec) ListTableJSON(ctx context.Context, table string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, e.bin(), "-j", "list", "table", "inet", table)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if strings.Contains(stderr.String(), "No such file or directory") {
			return nil, nil
		}
		return nil, fmt.Errorf("nft list table: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}

// ParseCounters extracts named counters from `nft -j list table` output.
func ParseCounters(raw []byte) (map[string]Counter, error) {
	out := map[string]Counter{}
	if len(raw) == 0 {
		return out, nil
	}
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse nft json: %w", err)
	}
	for _, obj := range doc.Nftables {
		c, ok := obj["counter"]
		if !ok {
			continue
		}
		var v struct {
			Name    string `json:"name"`
			Packets int64  `json:"packets"`
			Bytes   int64  `json:"bytes"`
		}
		if err := json.Unmarshal(c, &v); err != nil {
			continue
		}
		out[v.Name] = Counter{Packets: v.Packets, Bytes: v.Bytes}
	}
	return out, nil
}

// Counters reads the named counters of a table.
func Counters(ctx context.Context, r Runner, table string) (map[string]Counter, error) {
	raw, err := r.ListTableJSON(ctx, table)
	if err != nil {
		return nil, err
	}
	return ParseCounters(raw)
}
