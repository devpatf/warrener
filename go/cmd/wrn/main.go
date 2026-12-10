// Command wrn is the Warrener CLI, machine/device daemon and gateway.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/config"
	"github.com/devpatf/warrener/go/internal/instance"
	"github.com/devpatf/warrener/go/internal/version"
	"github.com/devpatf/warrener/go/pkg/ipc"
)

type globals struct {
	server   string
	json     bool
	socket   string
	instance string
	inst     instance.Instance
}

var g globals

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	root := newRoot()
	if err := root.ExecuteContext(ctx); err != nil {
		fmt.Fprintln(errOut, red("error:"), err)
		os.Exit(1)
	}
}

func newRoot() *cobra.Command {
	root := &cobra.Command{
		Use:           "wrn",
		Short:         "Warrener — WireGuard network management",
		SilenceUsage:  true,
		SilenceErrors: true,
		Version:       version.Version,
	}
	root.PersistentFlags().StringVar(&g.server, "server", os.Getenv("WARRENER_SERVER"), "Warrener server URL (default: from `wrn login`, $WARRENER_SERVER)")
	root.PersistentFlags().BoolVar(&g.json, "json", false, "output JSON")
	root.PersistentFlags().StringVar(&g.socket, "socket", "", "daemon socket (default: the instance's, $WARRENER_SOCKET for the default instance)")
	root.PersistentFlags().StringVar(&g.instance, "instance", os.Getenv(instance.Env),
		"daemon instance on this host, one per Warrener installation (default: the default instance; $WARRENER_INSTANCE)")
	root.PersistentPreRunE = func(*cobra.Command, []string) error {
		in, err := instance.Parse(g.instance)
		if err != nil {
			return err
		}
		g.inst = in
		if g.socket == "" {
			g.socket = in.Socket()
		}
		config.SetInstance(in)
		return nil
	}
	root.SetVersionTemplate("wrn {{.Version}}\n")

	root.AddGroup(&cobra.Group{ID: "conn", Title: "Connection:"}, &cobra.Group{ID: "admin", Title: "Administration:"})
	for _, c := range []*cobra.Command{newLogin(), newLogout(), newUp(), newDown(), newStatus(), newRouteAll(), newInstances(), newDaemon()} {
		c.GroupID = "conn"
		root.AddCommand(c)
	}
	for _, c := range []*cobra.Command{newNetwork(), newPeer(), newKey(), newRoute(), newExitNode(), newExitProfile(), newPolicy(), newUser(), newGroup()} {
		c.GroupID = "admin"
		root.AddCommand(c)
	}
	root.AddCommand(newVersion())
	for _, c := range platformCommands() {
		c.GroupID = "conn"
		root.AddCommand(c)
	}
	return root
}

func newVersion() *cobra.Command {
	return &cobra.Command{
		Use:   "version",
		Short: "Print the version of wrn and the daemon",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			v := map[string]string{"cli": version.Version}
			if version.Commit != "" {
				v["commit"] = version.Commit
			}
			if s, err := ipc.NewClient(g.socket).Status(cmd.Context()); err == nil {
				v["daemon"] = s.Version
			}
			if g.json {
				return printJSON(v)
			}
			fmt.Fprintf(out, "wrn %s", version.Version)
			if version.Commit != "" {
				fmt.Fprintf(out, " (%s)", version.Commit)
			}
			fmt.Fprintln(out)
			if d, ok := v["daemon"]; ok {
				fmt.Fprintf(out, "daemon %s\n", d)
			}
			return nil
		},
	}
}

// adminClient builds an /api/v1 client from WARRENER_API_KEY or the stored
// OAuth login.
func adminClient() (*api.Admin, error) {
	if key := os.Getenv("WARRENER_API_KEY"); key != "" {
		server := config.NormalizeServerURL(g.server)
		if server == "" {
			if c, err := config.LoadCredentials(); err == nil {
				server = c.ServerURL
			}
		}
		if server == "" {
			return nil, errors.New("no server: pass --server or set WARRENER_SERVER")
		}
		return api.NewAdmin(server, api.StaticToken(key)), nil
	}
	creds, err := config.LoadCredentials()
	if err != nil {
		return nil, err
	}
	if s := config.NormalizeServerURL(g.server); s != "" && s != creds.ServerURL {
		return nil, fmt.Errorf("logged in to %s, not %s (run `wrn login --server %s`)", creds.ServerURL, s, s)
	}
	return api.NewAdmin(creds.ServerURL, config.NewRefreshingSource(creds)), nil
}
