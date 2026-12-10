package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"

	"github.com/devpatf/warrener/go/internal/api"
)

// PolicyFile is the declarative `wrn policy apply -f` format.
//
//	prune: true
//	policies:
//	  - name: admins-ssh
//	    from: [group:Admins]
//	    to: [tag:server]
//	    services: [tcp:22, icmp]
type PolicyFile struct {
	Prune    *bool        `yaml:"prune"`
	Policies []PolicySpec `yaml:"policies"`
}

// PolicySpec is one policy in the file. Selectors and services can be
// shorthand strings ("group:Admins", "tcp:22") or full objects.
type PolicySpec struct {
	Name         string     `yaml:"name"`
	Description  string     `yaml:"description"`
	Enabled      *bool      `yaml:"enabled"`
	From         []yamlNode `yaml:"from"`
	Sources      []yamlNode `yaml:"sources"`
	To           []yamlNode `yaml:"to"`
	Destinations []yamlNode `yaml:"destinations"`
	Services     []yamlNode `yaml:"services"`
}

type yamlNode struct{ yaml.Node }

func (n *yamlNode) UnmarshalYAML(v *yaml.Node) error { n.Node = *v; return nil }

// ParsePolicyFile parses YAML (JSON is valid YAML too).
func ParsePolicyFile(b []byte) (*PolicyFile, error) {
	var f PolicyFile
	if err := yaml.Unmarshal(b, &f); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	for i, p := range f.Policies {
		if p.Name == "" {
			return nil, fmt.Errorf("policy #%d: name is required", i+1)
		}
		if seen[p.Name] {
			return nil, fmt.Errorf("policy %q defined twice", p.Name)
		}
		seen[p.Name] = true
	}
	return &f, nil
}

// selectorResolver turns shorthand references into IDs.
type selectorResolver interface {
	UserID(ctx context.Context, ref string) (string, error)
	GroupID(ctx context.Context, ref string) (string, error)
	PeerID(ctx context.Context, ref string) (string, error)
	NetworkID(ctx context.Context, ref string) (string, error)
	SegmentID(ctx context.Context, ref string) (string, error)
	RouteID(ctx context.Context, ref string) (string, error)
	ExitNodeID(ctx context.Context, ref string) (string, error)
}

// ParseSelector parses "type:value" (or "any").
func ParseSelector(ctx context.Context, r selectorResolver, s string) (api.Selector, error) {
	s = strings.TrimSpace(s)
	if s == "any" || s == "*" {
		return api.Selector{Type: "any"}, nil
	}
	if s == "internet" {
		return api.Selector{Type: "internet"}, nil
	}
	typ, val, ok := strings.Cut(s, ":")
	if !ok || val == "" {
		// bare CIDR/IP → cidr selector
		if _, err := netip.ParsePrefix(s); err == nil {
			return api.Selector{Type: "cidr", Value: s}, nil
		}
		if a, err := netip.ParseAddr(s); err == nil {
			return api.Selector{Type: "cidr", Value: netip.PrefixFrom(a, a.BitLen()).String()}, nil
		}
		return api.Selector{}, fmt.Errorf("selector %q: expected type:value (user, group, peer, tag, segment, network, route, cidr), any or internet", s)
	}
	var id string
	var err error
	switch typ {
	case "internet": // internet:<exit node> — the internet through an exit node
		if id, err = r.ExitNodeID(ctx, val); err != nil {
			return api.Selector{}, fmt.Errorf("selector %q: %w", s, err)
		}
		return api.Selector{Type: "internet", Via: id}, nil
	case "tag":
		return api.Selector{Type: "tag", Value: val}, nil
	case "cidr":
		p, err := netip.ParsePrefix(val)
		if err != nil {
			a, aerr := netip.ParseAddr(val)
			if aerr != nil {
				return api.Selector{}, fmt.Errorf("selector %q: invalid CIDR", s)
			}
			p = netip.PrefixFrom(a, a.BitLen())
		}
		return api.Selector{Type: "cidr", Value: p.Masked().String()}, nil
	case "user":
		id, err = r.UserID(ctx, val)
	case "group":
		id, err = r.GroupID(ctx, val)
	case "peer":
		id, err = r.PeerID(ctx, val)
	case "network":
		id, err = r.NetworkID(ctx, val)
	case "segment":
		id, err = r.SegmentID(ctx, val)
	case "route":
		id, err = r.RouteID(ctx, val)
	default:
		return api.Selector{}, fmt.Errorf("selector %q: unknown type %q", s, typ)
	}
	if err != nil {
		return api.Selector{}, fmt.Errorf("selector %q: %w", s, err)
	}
	return api.Selector{Type: typ, ID: id}, nil
}

// ParseService parses "tcp:22", "udp:53,5353", "tcp 8000-8100", "icmp", "any".
func ParseService(s string) (api.Service, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	switch s {
	case "any", "*", "all":
		return api.Service{Protocol: "any"}, nil
	case "icmp", "ping":
		return api.Service{Protocol: "icmp"}, nil
	}
	proto, ports, ok := strings.Cut(strings.Replace(s, " ", ":", 1), ":")
	if !ok || (proto != "tcp" && proto != "udp") {
		return api.Service{}, fmt.Errorf("service %q: expected tcp:PORTS, udp:PORTS, icmp or any", s)
	}
	ports = strings.ReplaceAll(ports, " ", "")
	for _, p := range strings.Split(ports, ",") {
		nums := []string{p}
		if lo, hi, isRange := strings.Cut(p, "-"); isRange {
			nums = []string{lo, hi}
		}
		for _, n := range nums {
			v, err := strconv.Atoi(n)
			if err != nil || v < 1 || v > 65535 {
				return api.Service{}, fmt.Errorf("service %q: invalid port %q", s, p)
			}
		}
	}
	return api.Service{Protocol: proto, Ports: ports}, nil
}

func nodeSelector(ctx context.Context, r selectorResolver, n yamlNode) (api.Selector, error) {
	if n.Kind == yaml.ScalarNode {
		return ParseSelector(ctx, r, n.Value)
	}
	var sel api.Selector
	if err := n.Decode(&sel); err != nil {
		return sel, err
	}
	if sel.Type == "" {
		return sel, fmt.Errorf("line %d: selector without type", n.Line)
	}
	// Objects may use a name in "id"; resolve non-UUIDs.
	if sel.ID != "" && !isUUID(sel.ID) && sel.Type != "tag" && sel.Type != "cidr" {
		return ParseSelector(ctx, r, sel.Type+":"+sel.ID)
	}
	return sel, nil
}

func nodeService(n yamlNode) (api.Service, error) {
	if n.Kind == yaml.ScalarNode {
		return ParseService(n.Value)
	}
	var s api.Service
	if err := n.Decode(&s); err != nil {
		return s, err
	}
	if s.Protocol == "" {
		return s, fmt.Errorf("line %d: service without protocol", n.Line)
	}
	if s.Protocol == "tcp" || s.Protocol == "udp" {
		return ParseService(s.Protocol + ":" + s.Ports)
	}
	return s, nil
}

// BuildPolicyInputs resolves a parsed file into PUT /policies inputs.
func BuildPolicyInputs(ctx context.Context, r selectorResolver, f *PolicyFile) ([]api.PolicyInput, error) {
	out := make([]api.PolicyInput, 0, len(f.Policies))
	for _, p := range f.Policies {
		in := api.PolicyInput{Name: p.Name, Description: p.Description, Enabled: true,
			Sources: []api.Selector{}, Destinations: []api.Selector{}, Services: []api.Service{}}
		if p.Enabled != nil {
			in.Enabled = *p.Enabled
		}
		for _, n := range append(p.From, p.Sources...) {
			s, err := nodeSelector(ctx, r, n)
			if err != nil {
				return nil, fmt.Errorf("policy %q: %w", p.Name, err)
			}
			in.Sources = append(in.Sources, s)
		}
		for _, n := range append(p.To, p.Destinations...) {
			s, err := nodeSelector(ctx, r, n)
			if err != nil {
				return nil, fmt.Errorf("policy %q: %w", p.Name, err)
			}
			in.Destinations = append(in.Destinations, s)
		}
		for _, n := range p.Services {
			s, err := nodeService(n)
			if err != nil {
				return nil, fmt.Errorf("policy %q: %w", p.Name, err)
			}
			in.Services = append(in.Services, s)
		}
		if len(in.Sources) == 0 || len(in.Destinations) == 0 {
			return nil, fmt.Errorf("policy %q: needs at least one source (from) and destination (to)", p.Name)
		}
		if len(in.Services) == 0 {
			in.Services = []api.Service{{Protocol: "any"}}
		}
		out = append(out, in)
	}
	return out, nil
}

// apiSelectorResolver implements selectorResolver against the server.
type apiSelectorResolver struct{ r *resolver }

func (s apiSelectorResolver) UserID(ctx context.Context, ref string) (string, error) {
	u, err := s.r.user(ctx, ref)
	if err != nil {
		return "", err
	}
	return u.ID, nil
}

func (s apiSelectorResolver) GroupID(ctx context.Context, ref string) (string, error) {
	gr, err := s.r.group(ctx, ref)
	if err != nil {
		return "", err
	}
	return gr.ID, nil
}

func (s apiSelectorResolver) PeerID(ctx context.Context, ref string) (string, error) {
	p, err := s.r.peer(ctx, ref, "")
	if err != nil {
		return "", err
	}
	return p.ID, nil
}

func (s apiSelectorResolver) NetworkID(ctx context.Context, ref string) (string, error) {
	if isUUID(ref) {
		return ref, nil
	}
	n, err := s.r.network(ctx, ref)
	if err != nil {
		return "", err
	}
	return n.ID, nil
}

func (s apiSelectorResolver) SegmentID(ctx context.Context, ref string) (string, error) {
	if isUUID(ref) {
		return ref, nil
	}
	netRef, segName, ok := strings.Cut(ref, "/")
	if !ok {
		return "", fmt.Errorf("use segment:<network>/<segment> or the segment id")
	}
	n, err := s.r.network(ctx, netRef)
	if err != nil {
		return "", err
	}
	var l api.List[api.Segment]
	if _, err := s.r.a.Get(ctx, "/networks/"+esc(n.ID)+"/segments", &l); err != nil {
		return "", err
	}
	for _, sg := range l.Items {
		if strings.EqualFold(sg.Name, segName) {
			return sg.ID, nil
		}
	}
	return "", fmt.Errorf("segment %q not found in %s", segName, n.Slug)
}

// ExitNodeID resolves an exit node by id or by its machine's name.
func (s apiSelectorResolver) ExitNodeID(ctx context.Context, ref string) (string, error) {
	if isUUID(ref) {
		return ref, nil
	}
	xs, err := api.ListAll[api.ExitNode](ctx, s.r.a, "/exit-nodes")
	if err != nil {
		return "", err
	}
	for _, x := range xs {
		if strings.EqualFold(x.PeerName, ref) {
			return x.ID, nil
		}
	}
	return "", fmt.Errorf("exit node %q not found", ref)
}

func (s apiSelectorResolver) RouteID(ctx context.Context, ref string) (string, error) {
	rt, err := s.r.route(ctx, ref)
	if err != nil {
		return "", err
	}
	return rt.ID, nil
}

// describer renders selectors with names for `policy ls`.
type describer struct {
	r      *resolver
	users  map[string]string
	peers  map[string]string
	routes map[string]string
	exits  map[string]string
}

func (d *describer) load(ctx context.Context) {
	d.users, d.peers, d.routes, d.exits = map[string]string{}, map[string]string{}, map[string]string{}, map[string]string{}
	if xs, err := api.ListAll[api.ExitNode](ctx, d.r.a, "/exit-nodes"); err == nil {
		for _, x := range xs {
			d.exits[x.ID] = x.PeerName
		}
	}
	if us, err := api.ListAll[api.User](ctx, d.r.a, "/users"); err == nil {
		for _, u := range us {
			d.users[u.ID] = u.Email
		}
	}
	if ps, err := api.ListAll[api.Peer](ctx, d.r.a, "/peers"); err == nil {
		for _, p := range ps {
			d.peers[p.ID] = p.Name
		}
	}
	if rs, err := api.ListAll[api.AdminRoute](ctx, d.r.a, "/routes"); err == nil {
		for _, r := range rs {
			d.routes[r.ID] = r.CIDR
		}
	}
}

func (d *describer) selector(ctx context.Context, s api.Selector) string {
	name := s.ID
	switch s.Type {
	case "internet":
		if s.Via != "" {
			return "internet:" + orID(d.exits[s.Via], s.Via)
		}
		return s.Type
	case "any":
		return s.Type
	case "tag", "cidr":
		return s.Type + ":" + s.Value
	case "user":
		name = orID(d.users[s.ID], s.ID)
	case "peer":
		name = orID(d.peers[s.ID], s.ID)
	case "route":
		name = orID(d.routes[s.ID], s.ID)
	case "group":
		if gr, err := d.r.group(ctx, s.ID); err == nil {
			name = gr.Name
		}
	case "network":
		if n, err := d.r.network(ctx, s.ID); err == nil {
			name = n.Slug
		}
	}
	return s.Type + ":" + name
}

func orID(name, id string) string {
	if name != "" {
		return name
	}
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func serviceString(s api.Service) string {
	if s.Protocol == "tcp" || s.Protocol == "udp" {
		return s.Protocol + ":" + s.Ports
	}
	return s.Protocol
}

func newPolicy() *cobra.Command {
	cmd := &cobra.Command{Use: "policy", Aliases: []string{"policies"}, Short: "Manage access policies (default deny)"}
	cmd.AddCommand(&cobra.Command{
		Use: "ls", Aliases: []string{"list"}, Short: "List policies", Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			if g.json {
				raw, err := a.Get(ctx, "/policies?limit=500", nil)
				if err != nil {
					return err
				}
				return printJSON(raw)
			}
			ps, err := api.ListAll[api.Policy](ctx, a, "/policies")
			if err != nil {
				return err
			}
			d := &describer{r: r}
			d.load(ctx)
			t := newTable("name", "enabled", "from", "to", "services", "hits")
			for _, p := range ps {
				var from, to, svc []string
				for _, s := range p.Sources {
					from = append(from, d.selector(ctx, s))
				}
				for _, s := range p.Destinations {
					to = append(to, d.selector(ctx, s))
				}
				for _, s := range p.Services {
					svc = append(svc, serviceString(s))
				}
				en := green("yes")
				if !p.Enabled {
					en = dim("no")
				}
				hits := "-"
				if p.Hits != nil {
					hits = strconv.FormatInt(*p.Hits, 10)
				}
				t.add(p.Name, en, strings.Join(from, ","), strings.Join(to, ","), strings.Join(svc, ","), hits)
			}
			t.print()
			return nil
		}),
	})

	var file string
	var prune, dryRun bool
	var apply *cobra.Command
	apply = &cobra.Command{
		Use:   "apply -f policies.yaml",
		Short: "Declaratively apply policies from a file (policy as code)",
		Long: `Applies the policies in the file by name. With --prune (or "prune: true" in the
file) policies on the server that are not in the file are deleted.

File format:
  prune: true
  policies:
    - name: admins-ssh
      description: Admins may SSH into servers
      from: [group:Admins]
      to: [tag:server]
      services: [tcp:22, icmp]
    - name: office-to-lab
      from: [network:office]
      to: [network:lab]
      services: [any]

Selectors: any, user:<email>, group:<name>, peer:<name|network/name>, tag:<tag>,
segment:<network>/<segment>, network:<slug>, route:<cidr|router/cidr>, cidr:<cidr>,
internet (destinations only: devices may then route all traffic through the gateway).
Services: tcp:22, tcp:80,443, udp:8000-8100, icmp, any.`,
		Args: cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			if file == "" {
				return fmt.Errorf("-f is required")
			}
			var b []byte
			var err error
			if file == "-" {
				b, err = readStdin()
			} else {
				b, err = os.ReadFile(file)
			}
			if err != nil {
				return err
			}
			pf, err := ParsePolicyFile(b)
			if err != nil {
				return fmt.Errorf("%s: %w", file, err)
			}
			inputs, err := BuildPolicyInputs(ctx, apiSelectorResolver{r}, pf)
			if err != nil {
				return err
			}
			doPrune := prune
			if pf.Prune != nil && !apply.Flags().Changed("prune") {
				doPrune = *pf.Prune
			}
			body := map[string]any{"policies": inputs, "prune": doPrune}
			if dryRun {
				return printJSON(body)
			}
			var res api.PolicyApplyResult
			raw, err := a.Send(ctx, http.MethodPut, "/policies", body, &res)
			if err != nil {
				return err
			}
			if g.json {
				return printJSON(raw)
			}
			fmt.Fprintf(out, "%s Policies applied: %d created, %d updated, %d deleted\n", green("✓"), len(res.Created), len(res.Updated), len(res.Deleted))
			for _, x := range []struct {
				sign  string
				names []string
			}{{green("+"), res.Created}, {amber("~"), res.Updated}, {red("-"), res.Deleted}} {
				for _, n := range x.names {
					fmt.Fprintf(out, "  %s %s\n", x.sign, n)
				}
			}
			return nil
		}),
	}
	apply.Flags().StringVarP(&file, "file", "f", "", "policy file (YAML/JSON, - for stdin)")
	apply.Flags().BoolVar(&prune, "prune", false, "delete server policies missing from the file")
	apply.Flags().BoolVar(&dryRun, "dry-run", false, "print the resolved request instead of applying")
	cmd.AddCommand(apply)

	var from, to, proto string
	var port int
	test := &cobra.Command{
		Use:     "test --from <who> --to <target>[:port]",
		Short:   "Ask the server whether a connection is allowed and by which policy",
		Example: "  wrn policy test --from user:alice@example.org --to cobalt:22\n  wrn policy test --from peer:grafana --to cidr:192.168.1.20 --proto tcp --port 445",
		Args:    cobra.NoArgs,
		RunE: withAdmin(func(ctx context.Context, a *api.Admin, r *resolver) error {
			sr := apiSelectorResolver{r}
			fromObj, err := testEndpoint(ctx, sr, from, true)
			if err != nil {
				return fmt.Errorf("--from: %w", err)
			}
			target, p := splitPort(to)
			if port == 0 {
				port = p
			}
			toObj, err := testEndpoint(ctx, sr, target, false)
			if err != nil {
				return fmt.Errorf("--to: %w", err)
			}
			if proto == "" {
				proto = "icmp"
				if port != 0 {
					proto = "tcp"
				}
			}
			body := map[string]any{"from": fromObj, "to": toObj, "protocol": proto}
			if port != 0 {
				body["port"] = port
			}
			var res api.PolicyTestResult
			raw, err := a.Send(ctx, http.MethodPost, "/policies/test", body, &res)
			if err != nil {
				return err
			}
			if g.json {
				return printJSON(raw)
			}
			what := proto
			if port != 0 {
				what += "/" + strconv.Itoa(port)
			}
			fmt.Fprintf(out, "%s %s → %s → %s %s\n", dim("path"),
				res.Path.From.Label+" "+dim(res.Path.From.Address), res.Path.Gateway.Label,
				res.Path.To.Label+" "+dim(res.Path.To.Address), dim(what))
			if res.Allowed {
				var names []string
				for _, m := range res.Matched {
					names = append(names, m.Name)
				}
				fmt.Fprintf(out, "%s allowed by %s\n", green("✓"), bold(strings.Join(names, ", ")))
			} else {
				reason := res.Reason
				if reason == "" {
					reason = "no policy allows this (default deny)"
				}
				fmt.Fprintf(out, "%s denied: %s\n", red("✕"), reason)
			}
			return nil
		}),
	}
	test.Flags().StringVar(&from, "from", "", "user:<email>, peer:<name> or cidr:<ip>")
	test.Flags().StringVar(&to, "to", "", "<peer>[:port], peer:<name>[:port] or cidr:<ip>[:port]")
	test.Flags().StringVar(&proto, "proto", "", "tcp|udp|icmp (default tcp with a port, else icmp)")
	test.Flags().IntVar(&port, "port", 0, "destination port")
	cmd.AddCommand(test)
	return cmd
}

// splitPort splits "cobalt:22", "cidr:10.0.0.1:22", "[fd00::1]:22".
func splitPort(s string) (string, int) {
	if strings.HasPrefix(s, "[") {
		if i := strings.Index(s, "]:"); i > 0 {
			if p, err := strconv.Atoi(s[i+2:]); err == nil {
				return s[1:i], p
			}
		}
		return strings.Trim(s, "[]"), 0
	}
	bare := strings.TrimPrefix(s, "cidr:")
	if _, err := netip.ParseAddr(bare); err == nil {
		return s, 0 // a bare IPv6 address has no port
	}
	if _, err := netip.ParsePrefix(bare); err == nil {
		return s, 0
	}
	i := strings.LastIndex(s, ":")
	if i < 0 {
		return s, 0
	}
	p, err := strconv.Atoi(s[i+1:])
	if err != nil {
		return s, 0
	}
	return s[:i], p
}

func testEndpoint(ctx context.Context, r selectorResolver, ref string, isFrom bool) (map[string]string, error) {
	if ref == "" {
		return nil, fmt.Errorf("required")
	}
	typ, val, ok := strings.Cut(ref, ":")
	if !ok {
		if a, err := netip.ParseAddr(ref); err == nil {
			return map[string]string{"cidr": netip.PrefixFrom(a, a.BitLen()).String()}, nil
		}
		if _, err := netip.ParsePrefix(ref); err == nil {
			return map[string]string{"cidr": ref}, nil
		}
		typ, val = "peer", ref
	}
	switch typ {
	case "user":
		if !isFrom {
			return nil, fmt.Errorf("a user can only be a source")
		}
		id, err := r.UserID(ctx, val)
		return map[string]string{"userId": id}, err
	case "peer":
		id, err := r.PeerID(ctx, val)
		return map[string]string{"peerId": id}, err
	case "cidr":
		if a, err := netip.ParseAddr(val); err == nil {
			val = netip.PrefixFrom(a, a.BitLen()).String()
		}
		return map[string]string{"cidr": val}, nil
	}
	return nil, fmt.Errorf("unknown endpoint type %q (user, peer, cidr)", typ)
}

func readStdin() ([]byte, error) { return io.ReadAll(os.Stdin) }
