package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/api"
	"github.com/devpatf/warrener/go/internal/config"
	"github.com/devpatf/warrener/go/pkg/ipc"
	"github.com/devpatf/warrener/go/pkg/oauthclient"
)

// interactiveLogin runs PKCE with a loopback redirect, or the device flow
// when requested or when no browser can be started.
func interactiveLogin(ctx context.Context, server string, deviceFlow bool) (*oauthclient.Token, error) {
	oc := oauthclient.New(server, oauthclient.ClientCLI)
	if _, err := oc.Metadata(ctx); err != nil {
		return nil, err
	}
	if !deviceFlow && os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("BROWSER") == "" {
		fmt.Fprintln(errOut, dim("No graphical session detected, using the device code flow."))
		deviceFlow = true
	}
	if !deviceFlow {
		tok, err := oc.LoginLoopback(ctx, oauthclient.LoopbackOptions{
			ShowURL: func(u string) {
				fmt.Fprintf(errOut, "Opening your browser to sign in…\nIf it doesn't open, visit:\n  %s\n\n", u)
			},
			OpenBrowser: func(u string) error {
				if err := oauthclient.DefaultOpenBrowser(u); err != nil {
					fmt.Fprintln(errOut, amber("Could not start a browser:"), err, dim("(use --device for the device code flow)"))
					return err
				}
				return nil
			},
		})
		return tok, err
	}
	dc, err := oc.StartDevice(ctx)
	if err != nil {
		return nil, err
	}
	fmt.Fprintf(errOut, "To sign in, open\n  %s\nand enter the code  %s\n", bold(dc.VerificationURI), bold(dc.UserCode))
	if dc.VerificationURIComplete != "" {
		fmt.Fprintf(errOut, "or open %s\n", dc.VerificationURIComplete)
	}
	fmt.Fprintln(errOut, dim("Waiting for approval…"))
	return oc.PollDevice(ctx, dc)
}

func resolveServer() (string, error) {
	if s := config.NormalizeServerURL(g.server); s != "" {
		return s, nil
	}
	if c, err := config.LoadCredentials(); err == nil && c.ServerURL != "" {
		return c.ServerURL, nil
	}
	return "", errors.New("no server given: use --server https://warrener.example")
}

func newLogin() *cobra.Command {
	var device bool
	cmd := &cobra.Command{
		Use:   "login",
		Short: "Sign in for admin commands (browser login, or --device code flow)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			server, err := resolveServer()
			if err != nil {
				return err
			}
			tok, err := interactiveLogin(cmd.Context(), server, device)
			if err != nil {
				return err
			}
			creds := &config.Credentials{ServerURL: server, ClientID: oauthclient.ClientCLI, Token: tok}
			ctx, cancel := context.WithTimeout(cmd.Context(), 15*time.Second)
			defer cancel()
			var me api.Me
			if _, err := api.NewAdmin(server, api.StaticToken(tok.AccessToken)).Get(ctx, "/auth/me", &me); err == nil {
				creds.UserEmail = me.User.Email
			}
			if err := creds.Save(); err != nil {
				return err
			}
			who := creds.UserEmail
			if who == "" {
				who = "your account"
			}
			fmt.Fprintf(out, "%s Signed in to %s as %s\n", green("✓"), server, bold(who))
			return nil
		},
	}
	cmd.Flags().BoolVar(&device, "device", false, "use the device code flow (no local browser)")
	return cmd
}

func newLogout() *cobra.Command {
	return &cobra.Command{
		Use:   "logout",
		Short: "End the device session and sign out the CLI (revokes tokens)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// End this host's device session (if the daemon runs in device mode).
			c := ipc.NewClient(g.socket)
			if st, err := c.Status(cmd.Context()); err == nil && st.Mode == ipc.ModeDevice && st.State != ipc.StateLoggedOut {
				if _, err := c.Logout(cmd.Context()); err != nil {
					fmt.Fprintln(errOut, amber("warning:"), "could not end the device session:", err)
				} else {
					fmt.Fprintf(out, "%s Device session ended\n", green("✓"))
				}
			}
			creds, err := config.LoadCredentials()
			if errors.Is(err, config.ErrNoCredentials) {
				fmt.Fprintln(out, "CLI not logged in.")
				return nil
			}
			if err != nil {
				return err
			}
			if creds.Token != nil && creds.Token.RefreshToken != "" {
				ctx, cancel := context.WithTimeout(cmd.Context(), 10*time.Second)
				defer cancel()
				cid := creds.ClientID
				if cid == "" {
					cid = oauthclient.ClientCLI
				}
				if err := oauthclient.New(creds.ServerURL, cid).Revoke(ctx, creds.Token.RefreshToken); err != nil {
					fmt.Fprintln(errOut, amber("warning:"), "could not revoke token:", err)
				}
			}
			if err := config.RemoveCredentials(); err != nil {
				return err
			}
			fmt.Fprintf(out, "%s Signed out of %s\n", green("✓"), creds.ServerURL)
			return nil
		},
	}
}
