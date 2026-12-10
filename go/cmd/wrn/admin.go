package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/devpatf/warrener/go/internal/api"
)

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func isUUID(s string) bool { return uuidRe.MatchString(s) }

func esc(s string) string { return url.PathEscape(s) }

// resolver maps human references (slug, name, email, cidr) to IDs.
type resolver struct {
	a        *api.Admin
	networks []api.Network
	groups   []api.Group
}

func (r *resolver) network(ctx context.Context, ref string) (*api.Network, error) {
	if r.networks == nil {
		ns, err := api.ListAll[api.Network](ctx, r.a, "/networks")
		if err != nil {
			return nil, err
		}
		r.networks = ns
	}
	for i, n := range r.networks {
		if n.ID == ref || n.Slug == ref || strings.EqualFold(n.Name, ref) {
			return &r.networks[i], nil
		}
	}
	return nil, fmt.Errorf("network %q not found", ref)
}

func (r *resolver) networkID(ctx context.Context, ref string) (string, error) {
	if ref == "" || isUUID(ref) {
		return ref, nil
	}
	n, err := r.network(ctx, ref)
	if err != nil {
		return "", err
	}
	return n.ID, nil
}

// peer resolves "name", "network/name" or an id.
func (r *resolver) peer(ctx context.Context, ref, network string) (*api.Peer, error) {
	if isUUID(ref) {
		var p api.Peer
		if _, err := r.a.Get(ctx, "/peers/"+ref, &p); err != nil {
			return nil, err
		}
		return &p, nil
	}
	if i := strings.Index(ref, "/"); i > 0 && network == "" {
		network, ref = ref[:i], ref[i+1:]
	}
	netID, err := r.networkID(ctx, network)
	if err != nil {
		return nil, err
	}
	ps, err := api.ListAll[api.Peer](ctx, r.a, "/peers"+api.Query("search", ref, "networkId", netID))
	if err != nil {
		return nil, err
	}
	var hits []api.Peer
	for _, p := range ps {
		if p.Name == ref || p.DNSName == ref || p.Hostname == ref {
			hits = append(hits, p)
		}
	}
	switch len(hits) {
	case 0:
		return nil, fmt.Errorf("peer %q not found", ref)
	case 1:
		return &hits[0], nil
	default:
		return nil, fmt.Errorf("peer %q is ambiguous (%d matches); use network/name or the id", ref, len(hits))
	}
}

func (r *resolver) user(ctx context.Context, ref string) (*api.User, error) {
	if isUUID(ref) {
		var u api.User
		if _, err := r.a.Get(ctx, "/users/"+ref, &u); err != nil {
			return nil, err
		}
		return &u, nil
	}
	us, err := api.ListAll[api.User](ctx, r.a, "/users"+api.Query("search", ref))
	if err != nil {
		return nil, err
	}
	for i, u := range us {
		if strings.EqualFold(u.Email, ref) || strings.EqualFold(u.DisplayName, ref) {
			return &us[i], nil
		}
	}
	return nil, fmt.Errorf("user %q not found", ref)
}

func (r *resolver) group(ctx context.Context, ref string) (*api.Group, error) {
	if r.groups == nil {
		gs, err := api.ListAll[api.Group](ctx, r.a, "/groups")
		if err != nil {
			return nil, err
		}
		r.groups = gs
	}
	for i, gr := range r.groups {
		if gr.ID == ref || strings.EqualFold(gr.Name, ref) {
			return &r.groups[i], nil
		}
	}
	return nil, fmt.Errorf("group %q not found", ref)
}

func (r *resolver) route(ctx context.Context, ref string) (*api.AdminRoute, error) {
	rs, err := api.ListAll[api.AdminRoute](ctx, r.a, "/routes")
	if err != nil {
		return nil, err
	}
	var hits []api.AdminRoute
	for _, rt := range rs {
		if rt.ID == ref {
			return &rt, nil
		}
		if rt.CIDR == ref || rt.PeerName+"/"+rt.CIDR == ref {
			hits = append(hits, rt)
		}
	}
	switch len(hits) {
	case 0:
		return nil, fmt.Errorf("route %q not found", ref)
	case 1:
		return &hits[0], nil
	default:
		return nil, fmt.Errorf("route %q is ambiguous; use peer/cidr or the id", ref)
	}
}

// withAdmin runs fn with an admin client and resolver.
func withAdmin(fn func(ctx context.Context, a *api.Admin, r *resolver) error) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, _ []string) error {
		a, err := adminClient()
		if err != nil {
			return err
		}
		return fn(cmd.Context(), a, &resolver{a: a})
	}
}

func withAdminArgs(fn func(ctx context.Context, a *api.Admin, r *resolver, args []string) error) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, args []string) error {
		a, err := adminClient()
		if err != nil {
			return err
		}
		return fn(cmd.Context(), a, &resolver{a: a}, args)
	}
}

func done(raw json.RawMessage, format string, a ...any) error {
	if g.json {
		if len(raw) == 0 {
			raw = json.RawMessage(`{"ok":true}`)
		}
		return printJSON(raw)
	}
	fmt.Fprintf(out, green("✓")+" "+format+"\n", a...)
	return nil
}

// ---- network ----

func newNetwork() *cobra.Command {
	cmd := &cobra.Command{Use: "network", Aliases: []string{"networks", "net"}, Short: "Manage networks"}
	cmd.AddCommand(&cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List networks", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, _ *resolver) error {
			var l api.List[api.Network]
			raw, err := a.Get(ctx, "/networks?limit=500", &l)
			if err != nil {
				return err
			}
			if g.json {
				return printJSON(raw)
			}
			t := newTable("slug", "name", "ipv4", "ipv6", "zone", "peers", "online")
			for _, n := range l.Items {
				t.add(n.Slug, n.Name, n.IPv4CIDR, n.IPv6CIDR, n.DNSZone, strconv.Itoa(n.PeerCount), strconv.Itoa(n.OnlineCount))
			}
			t.print()
			return nil
		}),
	})

	var c struct {
		name, desc, v4, v6, zone, color string
		mtu                             int
		ttl                             time.Duration
		groups                          []string
	}
	create := &cobra.Command{
		Use: "create <slug>", Short: "Create a network (CIDRs are auto-allocated if omitted)", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			body := map[string]any{"slug": args[0], "name": c.name}
			if c.name == "" {
				body["name"] = args[0]
			}
			set := func(k, v string) {
				if v != "" {
					body[k] = v
				}
			}
			set("description", c.desc)
			set("ipv4Cidr", c.v4)
			set("ipv6Cidr", c.v6)
			set("dnsZone", c.zone)
			set("color", c.color)
			if c.mtu > 0 {
				body["mtu"] = c.mtu
			}
			if c.ttl > 0 {
				body["deviceSessionTtlSeconds"] = int(c.ttl.Seconds())
			}
			if len(c.groups) > 0 {
				var ids []string
				for _, gr := range c.groups {
					grp, err := r.group(ctx, gr)
					if err != nil {
						return err
					}
					ids = append(ids, grp.ID)
				}
				body["deviceGroupIds"] = ids
			}
			var n api.Network
			raw, err := a.Send(ctx, http.MethodPost, "/networks", body, &n)
			if err != nil {
				return err
			}
			return done(raw, "Network %s created (%s, %s, zone %s)", bold(n.Slug), n.IPv4CIDR, n.IPv6CIDR, n.DNSZone)
		}),
	}
	f := create.Flags()
	f.StringVar(&c.name, "name", "", "display name (default: slug)")
	f.StringVar(&c.desc, "description", "", "description")
	f.StringVar(&c.v4, "ipv4", "", "IPv4 CIDR (e.g. 100.64.0.0/16)")
	f.StringVar(&c.v6, "ipv6", "", "IPv6 CIDR (/56 from the ULA prefix)")
	f.StringVar(&c.zone, "zone", "", "DNS zone (default <slug>.warrener.internal)")
	f.StringVar(&c.color, "color", "", "teal|blue|violet|rose|amber|lime|cyan|slate")
	f.IntVar(&c.mtu, "mtu", 0, "MTU")
	f.DurationVar(&c.ttl, "device-session-ttl", 0, "device session lifetime (e.g. 12h)")
	f.StringSliceVar(&c.groups, "device-groups", nil, "groups whose members may join with devices")
	cmd.AddCommand(create)

	cmd.AddCommand(&cobra.Command{
		Use: "show <network>", Short: "Show a network and its segments", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			id, err := r.networkID(ctx, args[0])
			if err != nil {
				return err
			}
			var n api.Network
			raw, err := a.Get(ctx, "/networks/"+esc(id), &n)
			if err != nil {
				return err
			}
			var segs api.List[api.Segment]
			segRaw, segErr := a.Get(ctx, "/networks/"+esc(id)+"/segments", &segs)
			if g.json {
				if segErr != nil {
					return printJSON(raw)
				}
				return printJSON(map[string]json.RawMessage{"network": raw, "segments": segRaw})
			}
			kv("Name", bold(n.Name), "Slug", n.Slug, "ID", n.ID, "Description", n.Description,
				"IPv4", n.IPv4CIDR, "IPv6", n.IPv6CIDR, "Gateway", strings.TrimSpace(n.GatewayIPv4+"  "+n.GatewayIPv6),
				"DNS zone", n.DNSZone, "MTU", strconv.Itoa(n.MTU),
				"Device session", human(time.Duration(n.DeviceSessionTTLSeconds)*time.Second),
				"Peers", fmt.Sprintf("%d (%d online)", n.PeerCount, n.OnlineCount), "Created", n.CreatedAt)
			if segErr == nil && len(segs.Items) > 0 {
				fmt.Fprintln(out)
				t := newTable("segment", "purpose", "ipv4", "ipv6")
				for _, s := range segs.Items {
					t.add(s.Name, s.Purpose, s.IPv4CIDR, s.IPv6CIDR)
				}
				t.print()
			}
			return nil
		}),
	})
	cmd.AddCommand(&cobra.Command{
		Use: "rm <network>", Aliases: []string{"delete"}, Short: "Delete a network (must have no peers)", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			id, err := r.networkID(ctx, args[0])
			if err != nil {
				return err
			}
			raw, err := a.Send(ctx, http.MethodDelete, "/networks/"+esc(id), nil, nil)
			if err != nil {
				return err
			}
			return done(raw, "Network %s deleted", args[0])
		}),
	})
	return cmd
}

// ---- peer ----

func newPeer() *cobra.Command {
	cmd := &cobra.Command{Use: "peer", Aliases: []string{"peers"}, Short: "Manage peers (machines and devices)"}
	var network, kind, tag, status, search, online string
	ls := &cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List peers", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			netID, err := r.networkID(ctx, network)
			if err != nil {
				return err
			}
			path := "/peers" + api.Query("networkId", netID, "kind", kind, "tag", tag, "status", status, "search", search, "online", online)
			if g.json {
				raw, err := a.Get(ctx, path, nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			ps, err := api.ListAll[api.Peer](ctx, a, path)
			if err != nil {
				return err
			}
			t := newTable("name", "kind", "ipv4", "ipv6", "tags", "status", "online", "handshake", "owner")
			for _, p := range ps {
				on := dim("no")
				if p.Online {
					on = green("yes")
				}
				t.add(p.Name, p.Kind, p.IPv4, p.IPv6, orDash(strings.Join(p.Tags, ",")), p.Status, on,
					ago(strp(p.LastHandshakeAt)), orDash(p.UserDisplayName))
			}
			t.print()
			return nil
		}),
	}
	f := ls.Flags()
	f.StringVar(&network, "network", "", "filter by network")
	f.StringVar(&kind, "kind", "", "machine|device")
	f.StringVar(&tag, "tag", "", "filter by tag")
	f.StringVar(&status, "status", "", "active|expired|disabled")
	f.StringVar(&search, "search", "", "search name/hostname")
	f.StringVar(&online, "online", "", "true|false")
	cmd.AddCommand(ls)

	var peerNet string
	show := &cobra.Command{
		Use: "show <peer>", Short: "Show a peer", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			p, err := r.peer(ctx, args[0], peerNet)
			if err != nil {
				return err
			}
			if g.json {
				raw, err := a.Get(ctx, "/peers/"+esc(p.ID), nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			on := red("offline")
			if p.Online {
				on = green("online")
			}
			kv("Name", bold(p.Name), "ID", p.ID, "Kind", p.Kind, "State", p.Status+", "+on, "Hostname", p.Hostname,
				"DNS name", p.DNSName, "Addresses", p.IPv4+"  "+p.IPv6, "Tags", strings.Join(p.Tags, ", "),
				"Owner", p.UserDisplayName, "OS", p.OS, "Version", p.Version, "Public key", p.PublicKey,
				"Endpoint", p.Endpoint, "Handshake", ago(strp(p.LastHandshakeAt)),
				"Traffic", fmt.Sprintf("↓ %s  ↑ %s", bytesHuman(p.RxBytes), bytesHuman(p.TxBytes)),
				"Expires", strp(p.ExpiresAt), "Created", p.CreatedAt)
			return nil
		}),
	}
	show.Flags().StringVar(&peerNet, "network", "", "network of the peer (if names are ambiguous)")
	cmd.AddCommand(show)

	rm := &cobra.Command{
		Use: "rm <peer>", Aliases: []string{"delete"}, Short: "Remove a machine / end a device session", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			p, err := r.peer(ctx, args[0], peerNet)
			if err != nil {
				return err
			}
			raw, err := a.Send(ctx, http.MethodDelete, "/peers/"+esc(p.ID), nil, nil)
			if err != nil {
				return err
			}
			return done(raw, "Peer %s removed", p.Name)
		}),
	}
	rm.Flags().StringVar(&peerNet, "network", "", "network of the peer")
	cmd.AddCommand(rm)

	var setTags []string
	tagCmd := &cobra.Command{
		Use:   "tag <peer> [+tag|-tag]...",
		Short: "Add (+tag), remove (-tag) or --set the tags of a peer",
		Args:  cobra.MinimumNArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			p, err := r.peer(ctx, args[0], peerNet)
			if err != nil {
				return err
			}
			tags := slices.Clone(p.Tags)
			if setTags != nil {
				tags = setTags
			}
			for _, t := range args[1:] {
				switch {
				case strings.HasPrefix(t, "-"):
					tags = slices.DeleteFunc(tags, func(x string) bool { return x == t[1:] })
				default:
					t = strings.TrimPrefix(t, "+")
					if !slices.Contains(tags, t) {
						tags = append(tags, t)
					}
				}
			}
			if tags == nil {
				tags = []string{}
			}
			raw, err := a.Send(ctx, http.MethodPatch, "/peers/"+esc(p.ID), map[string]any{"tags": tags}, nil)
			if err != nil {
				return err
			}
			return done(raw, "Tags of %s: %s", p.Name, orDash(strings.Join(tags, ", ")))
		}),
	}
	tagCmd.Flags().StringSliceVar(&setTags, "set", nil, "replace all tags")
	tagCmd.Flags().StringVar(&peerNet, "network", "", "network of the peer")
	cmd.AddCommand(tagCmd)

	for _, action := range []string{"disable", "enable"} {
		action := action
		short := "Disable a peer (the gateway drops it, its agent tears down)"
		if action == "enable" {
			short = "Enable a disabled peer again"
		}
		c := &cobra.Command{
			Use: action + " <peer>", Short: short, Args: cobra.ExactArgs(1),
			RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
				p, err := r.peer(ctx, args[0], peerNet)
				if err != nil {
					return err
				}
				raw, err := a.Send(ctx, http.MethodPost, "/peers/"+esc(p.ID)+"/"+action, struct{}{}, nil)
				if err != nil {
					return err
				}
				return done(raw, "Peer %s %s", p.Name, pastTense(action))
			}),
		}
		c.Flags().StringVar(&peerNet, "network", "", "network of the peer")
		cmd.AddCommand(c)
	}
	return cmd
}

// pastTense: approve → approved, reject → rejected, disable → disabled.
func pastTense(verb string) string {
	if strings.HasSuffix(verb, "e") {
		return verb + "d"
	}
	return verb + "ed"
}

// ---- enrollment keys ----

func newKey() *cobra.Command {
	cmd := &cobra.Command{Use: "key", Aliases: []string{"keys"}, Short: "Manage enrollment keys"}
	var c struct {
		network, segment, kind, name, expires string
		tags                                  []string
		reusable, ephemeral                   bool
		maxUses                               int
	}
	create := &cobra.Command{
		Use: "create", Short: "Create an enrollment key (shown once)", Args: cobra.NoArgs,
		Example: "  wrn key create --network home --tags server --reusable --expires 7d\n  wrn key create --kind gateway --name gw1",
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			body := map[string]any{"kind": c.kind, "reusable": c.reusable, "ephemeral": c.ephemeral, "tags": c.tags}
			if c.tags == nil {
				body["tags"] = []string{}
			}
			name := c.name
			if name == "" {
				name = c.kind + "-" + time.Now().Format("20060102-1504")
			}
			body["name"] = name
			if c.network != "" {
				id, err := r.networkID(ctx, c.network)
				if err != nil {
					return err
				}
				body["networkId"] = id
			} else if c.kind == "machine" {
				return fmt.Errorf("--network is required for machine keys")
			}
			if c.segment != "" {
				body["segmentId"] = c.segment
			}
			if c.maxUses > 0 {
				body["maxUses"] = c.maxUses
			}
			if c.expires != "" {
				d, err := api.ParseDuration(c.expires)
				if err != nil {
					return fmt.Errorf("--expires: %w", err)
				}
				body["expiresAt"] = time.Now().Add(d).UTC().Format(time.RFC3339)
			}
			var k api.EnrollmentKey
			raw, err := a.Send(ctx, http.MethodPost, "/enrollment-keys", body, &k)
			if err != nil {
				return err
			}
			if g.json {
				return printJSON(raw)
			}
			fmt.Fprintf(out, "%s Enrollment key %s created. It is shown only once:\n\n  %s\n\n", green("✓"), bold(k.Name), bold(k.Token))
			if k.Kind == "gateway" {
				fmt.Fprintf(out, "Start the gateway with:\n  wrn daemon --gateway --server %s --key %s --endpoint <public-host>:51820\n", a.BaseURL[:len(a.BaseURL)-len("/api/v1")], k.Token)
			} else {
				fmt.Fprintf(out, "Enroll a machine with:\n  sudo wrn up --server %s --key %s\n", a.BaseURL[:len(a.BaseURL)-len("/api/v1")], k.Token)
			}
			return nil
		}),
	}
	f := create.Flags()
	f.StringVar(&c.kind, "kind", "machine", "machine|gateway")
	f.StringVar(&c.name, "name", "", "key name")
	f.StringVar(&c.network, "network", "", "network (machine keys)")
	f.StringVar(&c.segment, "segment", "", "segment id (default: machines segment)")
	f.StringSliceVar(&c.tags, "tags", nil, "tags assigned to enrolled machines")
	f.BoolVar(&c.reusable, "reusable", false, "allow multiple enrollments")
	f.IntVar(&c.maxUses, "max-uses", 0, "maximum enrollments (reusable keys)")
	f.BoolVar(&c.ephemeral, "ephemeral", false, "remove machines when they go away")
	f.StringVar(&c.expires, "expires", "", "lifetime, e.g. 7d or 12h")
	cmd.AddCommand(create)

	cmd.AddCommand(&cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List enrollment keys", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			var l api.List[api.EnrollmentKey]
			raw, err := a.Get(ctx, "/enrollment-keys?limit=500", &l)
			if err != nil {
				return err
			}
			if g.json {
				return printJSON(raw)
			}
			t := newTable("name", "kind", "prefix", "network", "tags", "uses", "expires", "state")
			for _, k := range l.Items {
				netName := "-"
				if k.NetworkID != "" {
					if n, err := r.network(ctx, k.NetworkID); err == nil {
						netName = n.Slug
					}
				}
				uses := strconv.Itoa(k.Uses)
				if k.MaxUses != nil {
					uses += "/" + strconv.Itoa(*k.MaxUses)
				} else if !k.Reusable {
					uses += "/1"
				}
				state := green("active")
				if k.RevokedAt != nil {
					state = red("revoked")
				} else if k.ExpiresAt != nil {
					if t, err := time.Parse(time.RFC3339, *k.ExpiresAt); err == nil && t.Before(time.Now()) {
						state = dim("expired")
					}
				}
				exp := "never"
				if k.ExpiresAt != nil {
					exp = ago(*k.ExpiresAt)
				}
				t.add(k.Name, k.Kind, k.Prefix+"…", netName, orDash(strings.Join(k.Tags, ",")), uses, exp, state)
			}
			t.print()
			return nil
		}),
	})
	cmd.AddCommand(&cobra.Command{
		Use: "rm <key>", Aliases: []string{"revoke"}, Short: "Revoke an enrollment key (id, name or prefix)", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			id := args[0]
			if !isUUID(id) {
				ks, err := api.ListAll[api.EnrollmentKey](ctx, a, "/enrollment-keys")
				if err != nil {
					return err
				}
				id = ""
				for _, k := range ks {
					if k.Name == args[0] || k.Prefix == args[0] || strings.HasPrefix(args[0], k.Prefix) {
						id = k.ID
					}
				}
				if id == "" {
					return fmt.Errorf("enrollment key %q not found", args[0])
				}
			}
			raw, err := a.Send(ctx, http.MethodDelete, "/enrollment-keys/"+esc(id), nil, nil)
			if err != nil {
				return err
			}
			return done(raw, "Enrollment key %s revoked", args[0])
		}),
	})
	return cmd
}

// ---- routes ----

func newRoute() *cobra.Command {
	cmd := &cobra.Command{Use: "route", Aliases: []string{"routes"}, Short: "Manage advertised subnet routes"}
	var status, network string
	ls := &cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List routes", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			netID, err := r.networkID(ctx, network)
			if err != nil {
				return err
			}
			path := "/routes" + api.Query("status", status, "networkId", netID)
			if g.json {
				raw, err := a.Get(ctx, path, nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			rs, err := api.ListAll[api.AdminRoute](ctx, a, path)
			if err != nil {
				return err
			}
			t := newTable("cidr", "router", "mode", "status", "id")
			for _, rt := range rs {
				st := rt.Status
				switch st {
				case "approved":
					st = green(st)
				case "pending":
					st = amber(st)
				case "rejected", "disabled":
					st = dim(st)
				}
				t.add(rt.CIDR, rt.PeerName, rt.Mode, st, dim(rt.ID))
			}
			t.print()
			return nil
		}),
	}
	ls.Flags().StringVar(&status, "status", "", "pending|approved|rejected|disabled")
	ls.Flags().StringVar(&network, "network", "", "filter by network")
	cmd.AddCommand(ls)
	for _, action := range []string{"approve", "reject", "disable"} {
		action := action
		cmd.AddCommand(&cobra.Command{
			Use: action + " <route>", Short: strings.ToUpper(action[:1]) + action[1:] + " a route (id, cidr or router/cidr)", Args: cobra.ExactArgs(1),
			RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
				rt, err := r.route(ctx, args[0])
				if err != nil {
					return err
				}
				raw, err := a.Send(ctx, http.MethodPost, "/routes/"+esc(rt.ID)+"/"+action, struct{}{}, nil)
				if err != nil {
					return err
				}
				return done(raw, "Route %s via %s: %s", rt.CIDR, rt.PeerName, pastTense(action))
			}),
		})
	}
	return cmd
}

// ---- exit nodes ----

func newExitNode() *cobra.Command {
	cmd := &cobra.Command{Use: "exit-node", Aliases: []string{"exit-nodes"}, Short: "Manage exit nodes (machines that offer their uplink)"}
	var status string
	ls := &cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List exit nodes", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, _ *resolver) error {
			path := "/exit-nodes" + api.Query("status", status)
			if g.json {
				raw, err := a.Get(ctx, path, nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			xs, err := api.ListAll[api.ExitNode](ctx, a, path)
			if err != nil {
				return err
			}
			t := newTable("machine", "egress", "status", "slot", "id")
			for _, x := range xs {
				st := x.Status
				switch st {
				case "approved":
					st = green(st)
				case "pending":
					st = amber(st)
				default:
					st = dim(st)
				}
				egress := x.Egress
				if egress == "" {
					egress = dim("any")
				}
				t.add(x.PeerName, egress, st, fmt.Sprint(x.Slot), dim(x.ID))
			}
			t.print()
			return nil
		}),
	}
	ls.Flags().StringVar(&status, "status", "", "pending|approved|rejected|disabled")
	cmd.AddCommand(ls)
	for _, action := range []string{"approve", "reject", "disable"} {
		action := action
		cmd.AddCommand(&cobra.Command{
			Use: action + " <exit node>", Short: strings.ToUpper(action[:1]) + action[1:] + " an exit node (id or machine name)", Args: cobra.ExactArgs(1),
			RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
				id, err := apiSelectorResolver{r}.ExitNodeID(ctx, args[0])
				if err != nil {
					return err
				}
				raw, err := a.Send(ctx, http.MethodPost, "/exit-nodes/"+esc(id)+"/"+action, struct{}{}, nil)
				if err != nil {
					return err
				}
				return done(raw, "Exit node %s: %s", args[0], pastTense(action))
			}),
		})
	}
	return cmd
}

// ---- exit profiles ----

type exitProfileBody struct {
	Name        string            `json:"name,omitempty"`
	Description *string           `json:"description,omitempty"`
	Rules       []exitProfileRule `json:"rules,omitempty"`
	DNSExitID   *string           `json:"dnsExitId"`
}

type exitProfileRule struct {
	Services []api.Service `json:"services"`
	ExitID   *string       `json:"exitId"`
}

type exitProfileItem struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Rules       []exitProfileRule `json:"rules"`
	DNSExitID   string            `json:"dnsExitId"`
	SelectedBy  int               `json:"selectedBy"`
}

func newExitProfile() *cobra.Command {
	cmd := &cobra.Command{Use: "exit-profile", Aliases: []string{"exit-profiles"},
		Short: "Manage exit profiles (which traffic leaves through which exit node)"}
	cmd.AddCommand(&cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List exit profiles", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, _ *resolver) error {
			if g.json {
				raw, err := a.Get(ctx, "/exit-profiles", nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			ps, err := api.ListAll[exitProfileItem](ctx, a, "/exit-profiles")
			if err != nil {
				return err
			}
			names := map[string]string{}
			if xs, err := api.ListAll[api.ExitNode](ctx, a, "/exit-nodes"); err == nil {
				for _, x := range xs {
					names[x.ID] = x.PeerName
				}
			}
			t := newTable("name", "rules", "dns", "selected", "id")
			for _, p := range ps {
				var rules []string
				for _, r := range p.Rules {
					var svcs []string
					for _, s := range r.Services {
						svcs = append(svcs, serviceString(s))
					}
					to := "gateway"
					if r.ExitID != nil {
						to = orID(names[*r.ExitID], *r.ExitID)
					}
					rules = append(rules, strings.Join(svcs, ",")+"→"+to)
				}
				dns := dim("gateway")
				if p.DNSExitID != "" {
					dns = orID(names[p.DNSExitID], p.DNSExitID)
				}
				t.add(p.Name, strings.Join(rules, "  "), dns, fmt.Sprint(p.SelectedBy), dim(p.ID))
			}
			t.print()
			return nil
		}),
	})
	var rules []string
	var description, dnsVia string
	set := &cobra.Command{
		Use:   "set <name>",
		Short: "Create or replace an exit profile",
		Long: "Each --rule is SERVICES=WAY: services like a policy's (tcp:80,tcp:443,udp:443 or any), the way out an exit\n" +
			"node (machine name or id) or gateway. The first matching rule wins; other traffic takes the gateway's uplink.",
		Example: "  wrn exit-profile set web-via-cobalt --rule tcp:80,tcp:443,udp:443=cobalt --dns-via cobalt\n" +
			"  wrn exit-profile set all-via-cobalt --rule any=cobalt --dns-via cobalt",
		Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			res := apiSelectorResolver{r}
			body := exitProfileBody{Name: args[0]}
			if len(rules) == 0 {
				return errors.New("at least one --rule is required")
			}
			for _, spec := range rules {
				svcs, way, ok := strings.Cut(spec, "=")
				if !ok || svcs == "" || way == "" {
					return fmt.Errorf("rule %q: expected SERVICES=EXIT", spec)
				}
				var rule exitProfileRule
				for _, sv := range strings.Split(svcs, ",") {
					s, err := ParseService(sv)
					if err != nil {
						return fmt.Errorf("rule %q: %w", spec, err)
					}
					rule.Services = append(rule.Services, s)
				}
				if way != "gateway" {
					id, err := res.ExitNodeID(ctx, way)
					if err != nil {
						return err
					}
					rule.ExitID = &id
				}
				body.Rules = append(body.Rules, rule)
			}
			if dnsVia != "" && dnsVia != "gateway" {
				id, err := res.ExitNodeID(ctx, dnsVia)
				if err != nil {
					return err
				}
				body.DNSExitID = &id
			}
			if cmd.Flags().Changed("description") {
				body.Description = &description
			}
			ps, err := api.ListAll[exitProfileItem](ctx, a, "/exit-profiles")
			if err != nil {
				return err
			}
			for _, p := range ps {
				if strings.EqualFold(p.Name, args[0]) {
					raw, err := a.Send(ctx, http.MethodPatch, "/exit-profiles/"+esc(p.ID), body, nil)
					if err != nil {
						return err
					}
					return done(raw, "Exit profile %s updated", args[0])
				}
			}
			raw, err := a.Send(ctx, http.MethodPost, "/exit-profiles", body, nil)
			if err != nil {
				return err
			}
			return done(raw, "Exit profile %s created", args[0])
		}),
	}
	set.Flags().StringArrayVar(&rules, "rule", nil, "SERVICES=EXIT (repeatable, in order)")
	set.Flags().StringVar(&dnsVia, "dns-via", "", "resolve other names through this exit node (default: the gateway)")
	set.Flags().StringVar(&description, "description", "", "description shown to users")
	cmd.AddCommand(set)
	cmd.AddCommand(&cobra.Command{
		Use: "rm <name>", Aliases: []string{"delete"}, Short: "Delete an exit profile", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, _ *resolver, args []string) error {
			ps, err := api.ListAll[exitProfileItem](ctx, a, "/exit-profiles")
			if err != nil {
				return err
			}
			for _, p := range ps {
				if strings.EqualFold(p.Name, args[0]) || p.ID == args[0] {
					raw, err := a.Send(ctx, http.MethodDelete, "/exit-profiles/"+esc(p.ID), nil, nil)
					if err != nil {
						return err
					}
					return done(raw, "Exit profile %s deleted", p.Name)
				}
			}
			return fmt.Errorf("exit profile %q not found", args[0])
		}),
	})
	return cmd
}

// ---- users & groups ----

func newUser() *cobra.Command {
	cmd := &cobra.Command{Use: "user", Aliases: []string{"users"}, Short: "Manage users"}
	var search, status string
	ls := &cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List users", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			path := "/users" + api.Query("search", search, "status", status)
			if g.json {
				raw, err := a.Get(ctx, path, nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			us, err := api.ListAll[api.User](ctx, a, path)
			if err != nil {
				return err
			}
			t := newTable("email", "name", "role", "source", "status", "groups", "last login")
			for _, u := range us {
				var gn []string
				for _, id := range u.GroupIDs {
					if grp, err := r.group(ctx, id); err == nil {
						gn = append(gn, grp.Name)
					}
				}
				t.add(u.Email, u.DisplayName, u.Role, u.Source, u.Status, orDash(strings.Join(gn, ",")), ago(strp(u.LastLoginAt)))
			}
			t.print()
			return nil
		}),
	}
	ls.Flags().StringVar(&search, "search", "", "search email/name")
	ls.Flags().StringVar(&status, "status", "", "active|pending|disabled")
	cmd.AddCommand(ls)

	var name, role, password string
	invite := &cobra.Command{
		Use: "invite <email>", Short: "Create a local user", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			body := map[string]any{"email": args[0], "displayName": name, "role": role}
			if name == "" {
				body["displayName"] = strings.SplitN(args[0], "@", 2)[0]
			}
			if password != "" {
				body["password"] = password
			}
			var u api.User
			raw, err := a.Send(ctx, http.MethodPost, "/users", body, &u)
			if err != nil {
				return err
			}
			return done(raw, "User %s created (%s, %s)", bold(u.Email), u.Role, u.Status)
		}),
	}
	invite.Flags().StringVar(&name, "name", "", "display name")
	invite.Flags().StringVar(&role, "role", "member", "admin|member")
	invite.Flags().StringVar(&password, "password", "", "initial password")
	cmd.AddCommand(invite)
	return cmd
}

func newGroup() *cobra.Command {
	cmd := &cobra.Command{Use: "group", Aliases: []string{"groups"}, Short: "Manage groups"}
	cmd.AddCommand(&cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List groups", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			var l api.List[api.Group]
			raw, err := a.Get(ctx, "/groups?limit=500", &l)
			if err != nil {
				return err
			}
			if g.json {
				return printJSON(raw)
			}
			t := newTable("name", "source", "members", "description")
			for _, gr := range l.Items {
				t.add(gr.Name, gr.Source, strconv.Itoa(gr.MemberCount), orDash(gr.Description))
			}
			t.print()
			return nil
		}),
	})
	var desc string
	create := &cobra.Command{
		Use: "create <name>", Short: "Create a group", Args: cobra.ExactArgs(1),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			body := map[string]any{"name": args[0]}
			if desc != "" {
				body["description"] = desc
			}
			raw, err := a.Send(ctx, http.MethodPost, "/groups", body, nil)
			if err != nil {
				return err
			}
			return done(raw, "Group %s created", args[0])
		}),
	}
	create.Flags().StringVar(&desc, "description", "", "description")
	cmd.AddCommand(create)
	cmd.AddCommand(&cobra.Command{
		Use: "add-member <group> <user>...", Short: "Add users (email or id) to a group", Args: cobra.MinimumNArgs(2),
		RunE: withAdminArgs(func(ctx context.Context, a *api.Admin, r *resolver, args []string) error {
			grp, err := r.group(ctx, args[0])
			if err != nil {
				return err
			}
			// Members are derived from users' groupIds; PUT replaces the full set.
			all, err := api.ListAll[api.User](ctx, a, "/users")
			if err != nil {
				return err
			}
			var ids []string
			for _, u := range all {
				if slices.Contains(u.GroupIDs, grp.ID) {
					ids = append(ids, u.ID)
				}
			}
			var added []string
			for _, ref := range args[1:] {
				u, err := r.user(ctx, ref)
				if err != nil {
					return err
				}
				if !slices.Contains(ids, u.ID) {
					ids = append(ids, u.ID)
				}
				added = append(added, u.Email)
			}
			raw, err := a.Send(ctx, http.MethodPut, "/groups/"+esc(grp.ID)+"/members", map[string]any{"userIds": ids}, nil)
			if err != nil {
				return err
			}
			return done(raw, "Added %s to %s (%d members)", strings.Join(added, ", "), grp.Name, len(ids))
		}),
	})
	return cmd
}
