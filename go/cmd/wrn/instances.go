package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/pkg/ipc"
)

// daemonDown explains how to start the selected instance's daemon.
func daemonDown(err error) error {
	return fmt.Errorf("%w\n(%s)", err, daemonDownHint(g.inst.Unit()))
}

type instanceRow struct {
	Instance  string `json:"instance"`
	Socket    string `json:"socket"`
	Running   bool   `json:"running"`
	State     string `json:"state,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Interface string `json:"interface,omitempty"`
	ServerURL string `json:"serverUrl,omitempty"`
	Error     string `json:"error,omitempty"`
}

// knownInstances finds the instances on this host: the default socket, the runtime directories
// /run/warrener-<name>/ and the state directories /var/lib/warrener-<name>/ (stopped instances;
// on Windows %ProgramData%\Warrener-<name>).
func knownInstances() []instance.Instance {
	seen := map[string]instance.Instance{"": {}}
	def := instance.Instance{}.StateDir()
	prefix := filepath.Base(def) + "-"
	pats := []string{filepath.Join(filepath.Dir(def), prefix+"*")}
	if runtime.GOOS != "windows" {
		pats = append(pats, "/run/warrener-*")
	}
	for _, pat := range pats {
		dirs, _ := filepath.Glob(pat)
		for _, d := range dirs {
			name := strings.TrimPrefix(strings.TrimPrefix(filepath.Base(d), prefix), "warrener-")
			if in, err := instance.Parse(name); err == nil && !in.IsDefault() {
				seen[in.Name] = in
			}
		}
	}
	var out []instance.Instance
	for _, in := range seen {
		out = append(out, in)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func newInstances() *cobra.Command {
	return &cobra.Command{
		Use:   "instances",
		Short: "List the wrn daemons on this host (one per Warrener installation)",
		Example: `  wrn instances
  sudo systemctl enable --now wrn@work          # a second installation: instance "work"
  sudo wrn --instance work up --server https://warrener.example.com --key wek_…`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var rows []instanceRow
			for _, in := range knownInstances() {
				row := instanceRow{Instance: in.String(), Socket: in.Socket(), Interface: in.Interface()}
				ctx, cancel := context.WithTimeout(cmd.Context(), 2*time.Second)
				s, err := ipc.NewClient(in.Socket()).Status(ctx)
				cancel()
				if err == nil {
					row.Running, row.State, row.Mode, row.ServerURL, row.Error = true, s.State, s.Mode, s.ServerURL, s.Error
				} else if _, statErr := os.Stat(in.StateDir()); in.IsDefault() && statErr != nil {
					continue // default instance never used on this host
				}
				rows = append(rows, row)
			}
			if g.json {
				return printJSON(rows)
			}
			t := newTable("instance", "interface", "state", "mode", "server")
			for _, r := range rows {
				state := r.State
				if !r.Running {
					state = dim("not running")
				} else if r.Error != "" {
					state = red(state)
				}
				t.add(r.Instance, r.Interface, state, r.Mode, r.ServerURL)
			}
			t.print()
			return nil
		},
	}
}
