export type Selector =
  | { type: 'any' }
  | { type: 'user'; id: string }
  | { type: 'group'; id: string }
  | { type: 'peer'; id: string }
  | { type: 'tag'; value: string }
  | { type: 'segment'; id: string }
  | { type: 'network'; id: string }
  | { type: 'route'; id: string }
  | { type: 'cidr'; value: string }
  /** Destinations only: the public internet through the gateway's uplink, or with `via` through that exit node (§6). */
  | { type: 'internet'; via?: string };

export type Service = { protocol: 'any' } | { protocol: 'icmp' } | { protocol: 'tcp' | 'udp'; ports: string };

export interface CompiledRule {
  policyId: string;
  name: string;
  src4: string[];
  src6: string[];
  dst4: string[];
  dst6: string[];
  services: Service[];
  /** Only traffic leaving through this exit node (GatewayMap `firewall.rules[].exit`). */
  exit?: string;
}

export interface CompiledRuleset {
  /** Only rules where at least one family has both a source and a destination. */
  rules: CompiledRule[];
  /** Per active peer: aggregated AllowedIPs for its single WireGuard peer (the gateway). */
  allowedIpsByPeer: Record<string, string[]>;
  /** All enabled policies with their resolved sets (incl. empty ones), for the tester/explain. */
  explain: CompiledRule[];
  /** Per active peer: a rule with destination `internet` has the peer as a source (PeerMap `internet`). */
  internetByPeer: Record<string, boolean>;
  /** Some rule in `rules` has destination `internet`: the gateway masquerades egress (GatewayMap `firewall.internet`). */
  internet: boolean;
  /** Per active peer: live exit nodes a rule `internet via` lets it use (sorted ids). */
  exitsByPeer: Record<string, string[]>;
  /** The `internet` selector's prefixes (GatewayMap `exits.internet4/6`). */
  internet4: string[];
  internet6: string[];
}
