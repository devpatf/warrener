// Package netmap defines the PeerMap and GatewayMap documents served by the
// agent API (GET /api/agent/v1/netmap, docs/contracts.md §4) together with a
// few helpers shared by the daemon and Warrener Desktop.
package netmap

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/netip"
	"time"
)

// Kinds of maps.
const (
	KindPeer    = "peer"
	KindGateway = "gateway"
)

// DefaultInterface is used when a map does not name its interface.
const DefaultInterface = "wrn0"

// Envelope is the 200 body of GET /netmap.
type Envelope struct {
	Revision int64           `json:"revision"`
	Hash     string          `json:"hash"`
	Kind     string          `json:"kind"`
	Map      json.RawMessage `json:"map"`
}

// PeerMap is the map for machines and devices.
type PeerMap struct {
	Peer      PeerInfo      `json:"peer"`
	Interface PeerInterface `json:"interface"`
	Gateway   *GatewayPeer  `json:"gateway"` // nil while no gateway is enrolled
	DNS       *PeerDNS      `json:"dns"`
	Routes    *PeerRoutes   `json:"routes,omitempty"`
	ExpiresAt *time.Time    `json:"expiresAt"`
	// Internet: a policy lets this peer reach the internet through the gateway, so it may route all
	// its traffic there when the user asks for it (contracts §4, Routing all traffic).
	Internet bool `json:"internet,omitempty"`
}

// PeerInfo describes the peer itself.
type PeerInfo struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	NetworkID string `json:"networkId"`
	DNSName   string `json:"dnsName"`
}

// PeerInterface is the local WireGuard interface of a peer.
type PeerInterface struct {
	Name      string   `json:"name"`
	Addresses []string `json:"addresses"`
	MTU       int      `json:"mtu"`
}

// GatewayPeer is the single WireGuard peer (the hub) of a spoke.
type GatewayPeer struct {
	PublicKey        string   `json:"publicKey"`
	Endpoint         string   `json:"endpoint"`
	KeepaliveSeconds int      `json:"keepaliveSeconds"`
	AllowedIPs       []string `json:"allowedIPs"`
}

// PeerDNS is the split-DNS configuration of a spoke.
type PeerDNS struct {
	Servers       []string `json:"servers"`
	SearchDomains []string `json:"searchDomains"`
}

// PeerRoutes lists the subnets this peer advertises.
type PeerRoutes struct {
	Advertise []AdvertisedRoute `json:"advertise"`
}

// AdvertisedRoute is one subnet announced by a subnet router.
type AdvertisedRoute struct {
	CIDR   string `json:"cidr"`
	Mode   string `json:"mode"`   // masquerade | routed
	Status string `json:"status"` // pending | approved | rejected | disabled
}

// Route modes.
const (
	ModeMasquerade = "masquerade"
	ModeRouted     = "routed"
)

// GatewayMap is the map for the hub.
type GatewayMap struct {
	Gateway   GatewayInfo      `json:"gateway"`
	Interface GatewayInterface `json:"interface"`
	Peers     []GatewayPeerCfg `json:"peers"`
	Firewall  Firewall         `json:"firewall"`
	DNS       *GatewayDNS      `json:"dns"`
}

// GatewayInfo identifies the gateway.
type GatewayInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// GatewayInterface is the hub interface.
type GatewayInterface struct {
	Name       string   `json:"name"`
	ListenPort int      `json:"listenPort"`
	MTU        int      `json:"mtu"`
	Addresses  []string `json:"addresses"`
}

// GatewayPeerCfg is one spoke as seen by the gateway.
type GatewayPeerCfg struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	PublicKey  string     `json:"publicKey"`
	AllowedIPs []string   `json:"allowedIPs"`
	ExpiresAt  *time.Time `json:"expiresAt"`
}

// Firewall is the compiled rule set.
type Firewall struct {
	Rules []Rule `json:"rules"`
	// Internet: some rule lets peers out to the internet; the gateway masquerades what leaves
	// through other interfaces and accepts the replies.
	Internet bool `json:"internet,omitempty"`
}

// Rule is one compiled policy.
type Rule struct {
	PolicyID string    `json:"policyId"`
	Name     string    `json:"name"`
	Src4     []string  `json:"src4"`
	Src6     []string  `json:"src6"`
	Dst4     []string  `json:"dst4"`
	Dst6     []string  `json:"dst6"`
	Services []Service `json:"services"`
}

// Service is a protocol (+ ports) allowed by a rule.
type Service struct {
	Protocol string `json:"protocol"` // any | icmp | tcp | udp
	Ports    string `json:"ports,omitempty"`
}

// GatewayDNS configures the embedded resolver.
type GatewayDNS struct {
	Listen   []string `json:"listen"`
	Zones    []Zone   `json:"zones"`
	Upstream []string `json:"upstream"`
}

// Zone is an authoritative zone served by the gateway.
type Zone struct {
	Zone    string   `json:"zone"`
	Records []Record `json:"records"`
}

// Record is a DNS record relative to its zone.
type Record struct {
	Name  string `json:"name"`
	Type  string `json:"type"` // A | AAAA | CNAME
	Value string `json:"value"`
}

// InterfaceName returns the interface name or the default.
func (m *PeerMap) InterfaceName() string {
	if m.Interface.Name != "" {
		return m.Interface.Name
	}
	return DefaultInterface
}

// InterfaceName returns the interface name or the default.
func (m *GatewayMap) InterfaceName() string {
	if m.Interface.Name != "" {
		return m.Interface.Name
	}
	return DefaultInterface
}

// ActivePeers returns the peers whose session has not expired at now.
func (m *GatewayMap) ActivePeers(now time.Time) []GatewayPeerCfg {
	out := make([]GatewayPeerCfg, 0, len(m.Peers))
	for _, p := range m.Peers {
		if p.ExpiresAt != nil && !p.ExpiresAt.After(now) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// NextExpiry returns the earliest expiresAt after now, if any.
func (m *GatewayMap) NextExpiry(now time.Time) (time.Time, bool) {
	var next time.Time
	for _, p := range m.Peers {
		if p.ExpiresAt == nil || !p.ExpiresAt.After(now) {
			continue
		}
		if next.IsZero() || p.ExpiresAt.Before(next) {
			next = *p.ExpiresAt
		}
	}
	return next, !next.IsZero()
}

// ParsePrefixes parses a list of CIDRs; bare addresses become host prefixes.
func ParsePrefixes(in []string) ([]netip.Prefix, error) {
	out := make([]netip.Prefix, 0, len(in))
	for _, s := range in {
		p, err := ParsePrefix(s)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, nil
}

// ParsePrefix parses a CIDR or a bare address (as /32 or /128).
func ParsePrefix(s string) (netip.Prefix, error) {
	if p, err := netip.ParsePrefix(s); err == nil {
		return p, nil
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Prefix{}, fmt.Errorf("invalid prefix %q", s)
	}
	return netip.PrefixFrom(a, a.BitLen()), nil
}

// CanonicalHash returns the sha256 hex of the canonical JSON (sorted keys, no
// insignificant whitespace) of raw. The server computes the authoritative hash;
// this is used for static maps loaded from a file.
func CanonicalHash(raw []byte) (string, error) {
	var v any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		return "", err
	}
	b, err := json.Marshal(v) // map keys are sorted by encoding/json
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

// LoadFile parses a static map file: either a full Envelope or a bare map.
// kind is used when the file is a bare map.
func LoadFile(raw []byte, kind string) (*Envelope, error) {
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, fmt.Errorf("parse netmap file: %w", err)
	}
	if m, ok := probe["map"]; ok {
		var env Envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			return nil, fmt.Errorf("parse netmap envelope: %w", err)
		}
		env.Map = m
		if env.Kind == "" {
			env.Kind = kind
		}
		if env.Hash == "" {
			h, err := CanonicalHash(m)
			if err != nil {
				return nil, err
			}
			env.Hash = h
		}
		return &env, nil
	}
	h, err := CanonicalHash(raw)
	if err != nil {
		return nil, err
	}
	return &Envelope{Revision: 1, Hash: h, Kind: kind, Map: json.RawMessage(raw)}, nil
}
