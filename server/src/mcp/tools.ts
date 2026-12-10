import { plainToInstance } from 'class-transformer';
import { isUUID, validate, ValidationError } from 'class-validator';
import { AuditQuery } from '../audit/audit.controller';
import { AuditService } from '../audit/audit.service';
import { badRequest } from '../common/errors';
import { Actor, UserPrincipal } from '../common/principal';
import { CreateEnrollmentKeyDto, EnrollmentService } from '../enrollment/enrollment.service';
import { UpdateGatewayDto } from '../gateways/gateways.controller';
import { GatewaysService } from '../gateways/gateways.service';
import { CreateDnsRecordDto, CreateNetworkDto, CreateSegmentDto, NetworkQuery, UpdateNetworkDto, UpdateSegmentDto, COLORS } from '../networks/networks.dto';
import { NetworksService } from '../networks/networks.service';
import { OverviewService } from '../overview/overview.service';
import { PatchPeerDto, PeerQuery } from '../peers/peers.controller';
import { PeersService } from '../peers/peers.service';
import { ConfigPeersService, CreateConfigPeerDto, RotateConfigDto } from '../peers/config-peers.service';
import { defaultWgQuickOptions, PRIVATE_KEY_PLACEHOLDER, renderWgQuick } from '../peers/wg-quick';
import { AdvertiseDto } from '../agent-api/agent.dto';
import { PatchPolicyDto, PolicyInputDto, PolicyTestDto } from '../policies/policies.dto';
import { PoliciesService } from '../policies/policies.service';
import { PatchRouteDto, RouteQuery } from '../routes/routes.controller';
import { RoutesService } from '../routes/routes.service';
import { CreateGroupDto, CreateUserDto, GroupMembersDto, UpdateGroupDto, UpdateUserDto, UserQuery } from '../users/users.dto';
import { UsersService } from '../users/users.service';

/**
 * API key scope a tool needs (contracts §8): read = any key, write = 'write' or 'admin',
 * admin = 'admin' (identity management, like @RequireScope('admin') on the REST controllers).
 * Sessions and OAuth tokens of an admin may call every tool.
 */
export type ToolScope = 'read' | 'write' | 'admin';

export interface ToolCtx {
  principal: UserPrincipal;
  actor: Actor;
}

type Args = Record<string, unknown>;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: ToolScope;
  /** Only reads (default: scope === 'read'). */
  readOnly?: boolean;
  destructive?: boolean;
  inputSchema: Record<string, unknown>;
  run(args: Args, ctx: ToolCtx): Promise<unknown>;
}

export interface ToolServices {
  overview: OverviewService;
  networks: NetworksService;
  peers: PeersService;
  configs: ConfigPeersService;
  routes: RoutesService;
  policies: PoliciesService;
  gateways: GatewaysService;
  enrollment: EnrollmentService;
  users: UsersService;
  audit: AuditService;
}

export function mayUse(scope: ToolScope, p: UserPrincipal): boolean {
  if (p.via !== 'api_key') return true;
  const s = p.scopes ?? [];
  if (scope === 'read') return true;
  if (scope === 'write') return s.includes('write') || s.includes('admin');
  return s.includes('admin');
}

// ── argument validation: the REST DTOs, with the global ValidationPipe's settings ──────────────
function messages(errs: ValidationError[], prefix = ''): string[] {
  return errs.flatMap((e) => [
    ...Object.values(e.constraints ?? {}),
    ...messages(e.children ?? [], `${prefix}${e.property}.`).map((m) => (m.startsWith(prefix) ? m : `${prefix}${m}`)),
  ]);
}

async function dto<T extends object>(cls: new () => T, plain: Args): Promise<T> {
  const inst = plainToInstance(cls, plain, { enableImplicitConversion: false });
  const errs = await validate(inst, { whitelist: true, forbidNonWhitelisted: true });
  if (errs.length) throw badRequest(messages(errs).join('; '), 'VALIDATION_FAILED');
  return inst;
}

function uuid(args: Args, key = 'id'): string {
  const v = args[key];
  if (typeof v !== 'string' || !isUUID(v)) throw badRequest(`${key} must be a UUID`, 'VALIDATION_FAILED');
  return v;
}

/** Splits `key` off the arguments (the rest is validated as the DTO). */
function take(args: Args, key = 'id'): [string, Args] {
  const { [key]: _omit, ...rest } = args;
  void _omit;
  return [uuid(args, key), rest];
}

const done = { ok: true };

// ── JSON Schema helpers ───────────────────────────────────────────────────────
type Schema = Record<string, unknown>;
const str = (description: string, x: Schema = {}): Schema => ({ type: 'string', description, ...x });
const int = (description: string, x: Schema = {}): Schema => ({ type: 'integer', description, ...x });
const bool = (description: string): Schema => ({ type: 'boolean', description });
const id = (what: string): Schema => ({ type: 'string', format: 'uuid', description: `${what} ID (UUID)` });
const oneOf = (values: readonly string[], description: string): Schema => ({ type: 'string', enum: values, description });
const list = (items: Schema, description: string): Schema => ({ type: 'array', items, description });
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const page = {
  limit: int('Page size, 1-500 (default 50)', { minimum: 1, maximum: 500 }),
  offset: int('Items to skip (default 0)', { minimum: 0 }),
};
const name = (what: string) => str(`${what}: lowercase letters, digits and "-", max 63 chars`, { pattern: '^[a-z0-9][a-z0-9-]{0,62}$' });
const tags = list(name('Tag'), 'Tags (replaces the existing list)');
const v4 = str('IPv4 CIDR, canonical (e.g. 100.64.0.0/16); allocated automatically when omitted');
const v6 = str('IPv6 CIDR, canonical (e.g. fd3a:12:34:100::/56); allocated automatically when omitted');

const SELECTOR_TYPES = ['any', 'user', 'group', 'peer', 'segment', 'network', 'route', 'tag', 'cidr', 'internet'];
const selector: Schema = {
  type: 'object',
  description:
    'Exactly one of: {"type":"any"} | {"type":"user"|"group"|"peer"|"segment"|"network"|"route","id":"<uuid>"} | ' +
    '{"type":"tag","value":"<tag>"} | {"type":"cidr","value":"<canonical CIDR>"} | ' +
    '{"type":"internet","via"?:"<exit node uuid>"} (destinations only: public internet through the gateway, or through that ' +
    'exit node; devices may then route all traffic there)',
  properties: { type: oneOf(SELECTOR_TYPES, 'Selector type'), id: id('Object'), value: str('Tag or CIDR'), via: id('Exit node') },
  required: ['type'],
  additionalProperties: false,
};
const service: Schema = {
  type: 'object',
  description: '{"protocol":"any"} | {"protocol":"icmp"} | {"protocol":"tcp"|"udp","ports":"22" | "80,443" | "8000-8100"}',
  properties: { protocol: oneOf(['any', 'icmp', 'tcp', 'udp'], 'Protocol'), ports: str('Ports for tcp/udp') },
  required: ['protocol'],
  additionalProperties: false,
};
const policyProps = {
  name: str('Policy name, 1-100 chars (letters, digits, space, _ . : -)'),
  description: str('Free text, max 1000 chars'),
  enabled: bool('Enabled (default true)'),
  sources: list(selector, 'Who may open connections (at least one)'),
  destinations: list(selector, 'What they may reach (at least one)'),
  services: list(service, 'Allowed protocols/ports (at least one)'),
};
const networkProps = {
  name: str('Display name, 1-100 chars'),
  description: str('Free text, max 500 chars'),
  dnsZone: str('DNS zone, e.g. home.warrener.internal'),
  mtu: int('Interface MTU, 1280-9000', { minimum: 1280, maximum: 9000 }),
  deviceSessionTtlSeconds: int('How long a user device session lasts, 300 s - 30 days', { minimum: 300, maximum: 2592000 }),
  color: oneOf(COLORS, 'Dashboard color'),
  deviceGroupIds: list(id('Group'), 'Groups whose members may connect their devices to this network (admins always may)'),
};
const advertise = list(
  obj({ cidr: str('Canonical CIDR of a subnet behind the host, e.g. 192.168.88.0/24'), mode: oneOf(['masquerade', 'routed'], 'NAT mode (default masquerade)') }, ['cidr']),
  'Subnets behind the host (approved right away)',
);
const WG_KEY_HINT =
  'Generate the key pair where the config will be used (`wg genkey | tee key | wg pubkey`) and pass only the public key; ' +
  'never send the private key to the server. The result contains `config`, a wg-quick file with the placeholder <PRIVATE KEY>: ' +
  'fill it in locally and save it as `<fileName>.conf` (e.g. /etc/wireguard/), or show it to the user as a QR code.';

/** REST result plus a ready wg-quick template (private key left as a placeholder). */
async function withTemplate(networks: NetworksService, r: Awaited<ReturnType<ConfigPeersService['create']>>) {
  const slug = (await networks.row(r.peer.networkId)).slug;
  return {
    ...r,
    fileName: `wrn-${slug}`.slice(0, 15).replace(/-+$/, ''),
    config: renderWgQuick(r.wireguard, PRIVATE_KEY_PLACEHOLDER, defaultWgQuickOptions(r.wireguard), `Warrener · ${r.peer.name}`),
  };
}

const userProps = {
  displayName: str('Display name, 1-100 chars'),
  role: oneOf(['admin', 'member'], 'Role'),
  password: str('Initial password, 10-200 chars (omit for OIDC-only users)'),
};

export function buildTools(s: ToolServices): ToolDef[] {
  return [
    // ── read ─────────────────────────────────────────────────────────────────
    {
      name: 'get_overview',
      title: 'Overview',
      description: 'Counts (peers online/total, devices, machines, routes approved/pending, policies, users), the gateway and the latest audit events.',
      scope: 'read',
      inputSchema: obj({}),
      run: async () => {
        const o = await s.overview.overview();
        return { counts: o.counts, gateway: o.gateway, recentEvents: o.recentEvents };
      },
    },
    {
      name: 'list_networks',
      title: 'List networks',
      description: 'All overlay networks with their CIDRs, DNS zone and peer counts.',
      scope: 'read',
      inputSchema: obj({ ...page }),
      run: async (a, c) => s.networks.list(await dto(NetworkQuery, a), c.principal),
    },
    {
      name: 'get_network',
      title: 'Get network',
      description: 'One network with its segments (IP sub-ranges for devices/machines) and custom DNS records.',
      scope: 'read',
      inputSchema: obj({ id: id('Network') }, ['id']),
      run: async (a) => {
        const nid = uuid(a);
        const [network, segments, dnsRecords] = await Promise.all([s.networks.get(nid), s.networks.segments(nid), s.networks.dnsRecords(nid)]);
        return { network, segments: segments.items, dnsRecords: dnsRecords.items };
      },
    },
    {
      name: 'list_peers',
      title: 'List peers',
      description: 'Peers (machines and user devices) with addresses, status, online state and tags. Filters combine with AND.',
      scope: 'read',
      inputSchema: obj({
        kind: oneOf(['machine', 'device'], 'Only machines or only user devices'),
        networkId: id('Network'),
        tag: str('Only peers with this tag'),
        status: oneOf(['active', 'expired', 'disabled'], 'Effective status'),
        online: bool('Only peers with a recent handshake (true) or without (false)'),
        search: str('Substring of name, hostname or address'),
        userId: id('Owner (user)'),
        ...page,
      }),
      run: async (a) => s.peers.list(await dto(PeerQuery, a)),
    },
    {
      name: 'get_peer',
      title: 'Get peer',
      description: 'One peer with all details.',
      scope: 'read',
      inputSchema: obj({ id: id('Peer') }, ['id']),
      run: async (a) => s.peers.get(uuid(a)),
    },
    {
      name: 'list_routes',
      title: 'List routes',
      description: 'Subnets advertised by subnet-router machines. New routes are pending until an admin approves them.',
      scope: 'read',
      inputSchema: obj({
        status: oneOf(['pending', 'approved', 'rejected', 'disabled'], 'Route status'),
        networkId: id('Network'),
        peerId: id('Router peer'),
        ...page,
      }),
      run: async (a) => s.routes.list(await dto(RouteQuery, a)),
    },
    {
      name: 'list_policies',
      title: 'List policies',
      description: 'Access policies (allow rules; everything else is denied).',
      scope: 'read',
      inputSchema: obj({}),
      run: () => s.policies.list(),
    },
    {
      name: 'get_policy',
      title: 'Get policy',
      description: 'One access policy.',
      scope: 'read',
      inputSchema: obj({ id: id('Policy') }, ['id']),
      run: async (a) => s.policies.get(uuid(a)),
    },
    {
      name: 'test_policy',
      title: 'Test a connection',
      description: 'Would this connection be allowed? Returns the verdict and the matching policies.',
      scope: 'read',
      readOnly: true,
      inputSchema: obj(
        {
          from: { ...obj({ peerId: id('Source peer'), userId: id('Source user (any of their devices)'), cidr: str('Source CIDR') }), description: 'Source: one of peerId, userId or cidr' },
          to: { ...obj({ peerId: id('Destination peer'), cidr: str('Destination CIDR or address') }), description: 'Destination: peerId or cidr' },
          protocol: oneOf(['tcp', 'udp', 'icmp'], 'Protocol'),
          port: int('Destination port for tcp/udp', { minimum: 1, maximum: 65535 }),
        },
        ['from', 'to', 'protocol'],
      ),
      run: async (a) => s.policies.test(await dto(PolicyTestDto, a)),
    },
    {
      name: 'list_gateways',
      title: 'List gateways',
      description: 'Gateways (WireGuard hubs) with endpoint, version and status.',
      scope: 'read',
      inputSchema: obj({}),
      run: () => s.gateways.list(),
    },
    {
      name: 'list_enrollment_keys',
      title: 'List enrollment keys',
      description: 'Keys for enrolling machines and gateways (secrets are not included).',
      scope: 'read',
      inputSchema: obj({}),
      run: () => s.enrollment.list(),
    },
    {
      name: 'list_audit_events',
      title: 'List audit events',
      description: 'Audit log, newest first.',
      scope: 'read',
      inputSchema: obj({
        action: str('Exact action (peer.disable) or prefix with * (peer.*)'),
        actorId: str('Actor ID'),
        targetId: str('Target object ID'),
        from: str('ISO 8601 start time', { format: 'date-time' }),
        to: str('ISO 8601 end time', { format: 'date-time' }),
        ...page,
      }),
      run: async (a) => s.audit.list(await dto(AuditQuery, a)),
    },
    {
      name: 'list_users',
      title: 'List users',
      description: 'Users with role, status and groups.',
      scope: 'admin',
      readOnly: true,
      inputSchema: obj({ search: str('Substring of email or name'), status: oneOf(['active', 'pending', 'disabled'], 'Status'), ...page }),
      run: async (a) => s.users.list(await dto(UserQuery, a)),
    },
    {
      name: 'list_groups',
      title: 'List groups',
      description: 'User groups with their members.',
      scope: 'admin',
      readOnly: true,
      inputSchema: obj({}),
      run: () => s.users.listGroups(),
    },

    // ── write ────────────────────────────────────────────────────────────────
    {
      name: 'create_network',
      title: 'Create network',
      description: 'Creates an overlay network. CIDRs and DNS zone are allocated automatically when omitted.',
      scope: 'write',
      inputSchema: obj({ ...networkProps, slug: name('Slug'), ipv4Cidr: v4, ipv6Cidr: v6 }, ['name', 'slug']),
      run: async (a, c) => s.networks.create(await dto(CreateNetworkDto, a), c.actor),
    },
    {
      name: 'update_network',
      title: 'Update network',
      description: 'Changes name, description, DNS zone, MTU, device session TTL, color or device groups of a network.',
      scope: 'write',
      inputSchema: obj({ id: id('Network'), ...networkProps }, ['id']),
      run: async (a, c) => {
        const [nid, rest] = take(a);
        return s.networks.update(nid, await dto(UpdateNetworkDto, rest), c.actor);
      },
    },
    {
      name: 'delete_network',
      title: 'Delete network',
      description: 'Deletes a network (fails while it still has peers).',
      scope: 'write',
      destructive: true,
      inputSchema: obj({ id: id('Network') }, ['id']),
      run: async (a, c) => (await s.networks.remove(uuid(a), c.actor), done),
    },
    {
      name: 'create_segment',
      title: 'Create segment',
      description: 'Creates a segment (IP sub-range) inside a network.',
      scope: 'write',
      inputSchema: obj(
        { networkId: id('Network'), name: name('Segment name'), purpose: oneOf(['devices', 'machines', 'custom'], 'What the segment is for'), ipv4Cidr: v4, ipv6Cidr: v6 },
        ['networkId', 'name', 'purpose'],
      ),
      run: async (a, c) => {
        const [nid, rest] = take(a, 'networkId');
        return s.networks.createSegment(nid, await dto(CreateSegmentDto, rest), c.actor);
      },
    },
    {
      name: 'update_segment',
      title: 'Update segment',
      description:
        'Renames a segment or changes its purpose or prefixes. Prefixes can only change while the segment has no peers; a network keeps at least one devices and one machines segment.',
      scope: 'write',
      inputSchema: obj(
        {
          id: id('Segment'),
          name: name('Segment name'),
          purpose: oneOf(['devices', 'machines', 'custom'], 'What the segment is for'),
          ipv4Cidr: str('New IPv4 CIDR inside the network, canonical (e.g. 100.64.3.0/24)'),
          ipv6Cidr: str('New IPv6 CIDR inside the network, canonical (e.g. fd3a:12:34:103::/64)'),
        },
        ['id'],
      ),
      run: async (a, c) => {
        const [sid, rest] = take(a);
        return s.networks.updateSegment(sid, await dto(UpdateSegmentDto, rest), c.actor);
      },
    },
    {
      name: 'delete_segment',
      title: 'Delete segment',
      description: 'Deletes an empty segment.',
      scope: 'write',
      destructive: true,
      inputSchema: obj({ id: id('Segment') }, ['id']),
      run: async (a, c) => (await s.networks.removeSegment(uuid(a), c.actor), done),
    },
    {
      name: 'create_dns_record',
      title: 'Create DNS record',
      description: "Adds a record to a network's DNS zone (peers get <name>.<zone> automatically, with an A record).",
      scope: 'write',
      inputSchema: obj(
        {
          networkId: id('Network'),
          name: str('Relative name, e.g. nas or *.apps'),
          type: oneOf(['A', 'AAAA', 'CNAME'], 'Record type'),
          value: str('IPv4 (A), IPv6 (AAAA) or target name (CNAME)'),
        },
        ['networkId', 'name', 'type', 'value'],
      ),
      run: async (a, c) => {
        const [nid, rest] = take(a, 'networkId');
        return s.networks.createDnsRecord(nid, await dto(CreateDnsRecordDto, rest), c.actor);
      },
    },
    {
      name: 'delete_dns_record',
      title: 'Delete DNS record',
      description: 'Deletes a custom DNS record.',
      scope: 'write',
      destructive: true,
      inputSchema: obj({ id: id('DNS record') }, ['id']),
      run: async (a, c) => (await s.networks.removeDnsRecord(uuid(a), c.actor), done),
    },
    {
      name: 'update_peer',
      title: 'Update peer',
      description: 'Renames a peer or replaces its tags.',
      scope: 'write',
      inputSchema: obj({ id: id('Peer'), name: name('Peer name'), tags }, ['id']),
      run: async (a, c) => {
        const [pid, rest] = take(a);
        return s.peers.update(pid, await dto(PatchPeerDto, rest), c.actor);
      },
    },
    {
      name: 'set_peer_disabled',
      title: 'Disable or enable peer',
      description: 'Disables (cuts off immediately) or re-enables a peer.',
      scope: 'write',
      inputSchema: obj({ id: id('Peer'), disabled: bool('true = disable, false = enable') }, ['id', 'disabled']),
      run: async (a, c) => {
        if (typeof a.disabled !== 'boolean') throw badRequest('disabled must be a boolean', 'VALIDATION_FAILED');
        return s.peers.setDisabled(uuid(a), a.disabled, c.actor);
      },
    },
    {
      name: 'delete_peer',
      title: 'Delete peer',
      description: 'Deletes a peer and frees its addresses. A machine has to be enrolled again afterwards.',
      scope: 'write',
      destructive: true,
      inputSchema: obj({ id: id('Peer') }, ['id']),
      run: async (a, c) => (await s.peers.remove(uuid(a), c.actor), done),
    },
    {
      name: 'create_wireguard_peer',
      title: 'Create peer with WireGuard config',
      description:
        'Adds a peer that runs plain WireGuard instead of the Warrener agent: a host (kind machine, e.g. NAS, router, appliance; tags and ' +
        'subnets possible) or a phone/tablet (kind device, owned by userId or the caller). ' +
        WG_KEY_HINT,
      scope: 'write',
      inputSchema: obj(
        {
          kind: oneOf(['machine', 'device'], 'machine = host, device = a person\'s phone/tablet'),
          name: name('Peer name (becomes the DNS name)'),
          publicKey: str('Base64 WireGuard public key (44 chars)'),
          networkId: id('Network'),
          segmentId: id('Segment (machines, optional)'),
          tags: list(name('Tag'), 'Tags (machines)'),
          userId: id('Owner (devices; default: the caller)'),
          expiresAt: str('ISO 8601 expiry (omit for none)', { format: 'date-time' }),
          advertiseRoutes: advertise,
        },
        ['kind', 'name', 'publicKey', 'networkId'],
      ),
      run: async (a, c) => withTemplate(s.networks, await s.configs.create(await dto(CreateConfigPeerDto, a), c.actor, c.principal.user.id)),
    },
    {
      name: 'rotate_wireguard_key',
      title: 'New WireGuard key for a config peer',
      description:
        'Replaces the public key of a peer created with create_wireguard_peer; its old config stops working at once (name, addresses and ' +
        'policies stay). expiresAt: omit = keep, null = no expiry. ' +
        WG_KEY_HINT,
      scope: 'write',
      inputSchema: obj(
        { id: id('Peer'), publicKey: str('Base64 WireGuard public key (44 chars)'), expiresAt: { type: ['string', 'null'], format: 'date-time', description: 'ISO 8601 expiry, null = none' } },
        ['id', 'publicKey'],
      ),
      run: async (a, c) => {
        const [pid, rest] = take(a);
        return withTemplate(s.networks, await s.configs.rotate(pid, await dto(RotateConfigDto, rest), c.actor));
      },
    },
    {
      name: 'set_peer_routes',
      title: 'Set subnets of a config host',
      description:
        'Declaratively sets the subnets behind a host created with create_wireguard_peer: new ones are approved at once, missing ones ' +
        'withdrawn. Machines with the agent advertise their own routes (`wrn up --advertise-routes`).',
      scope: 'write',
      inputSchema: obj({ id: id('Peer'), advertise }, ['id', 'advertise']),
      run: async (a, c) => {
        const [pid, rest] = take(a);
        return s.routes.setConfigRoutes(pid, (await dto(AdvertiseDto, rest)).advertise, c.actor, c.principal.user);
      },
    },
    {
      name: 'set_route_status',
      title: 'Approve, reject or disable route',
      description: 'Approves (publishes the subnet to the overlay), rejects or disables an advertised route.',
      scope: 'write',
      inputSchema: obj({ id: id('Route'), status: oneOf(['approved', 'rejected', 'disabled'], 'New status') }, ['id', 'status']),
      run: async (a, c) => {
        const rid = uuid(a);
        if (a.status === 'approved') return s.routes.approve(rid, c.actor, c.principal.user);
        if (a.status === 'rejected') return s.routes.reject(rid, c.actor);
        if (a.status === 'disabled') return s.routes.disable(rid, c.actor);
        throw badRequest('status must be approved, rejected or disabled', 'VALIDATION_FAILED');
      },
    },
    {
      name: 'update_route',
      title: 'Update route',
      description: 'Changes NAT mode (masquerade: no return route needed in the LAN; routed: no NAT) or description of a route.',
      scope: 'write',
      inputSchema: obj({ id: id('Route'), mode: oneOf(['masquerade', 'routed'], 'NAT mode'), description: str('Free text, max 500 chars') }, ['id']),
      run: async (a, c) => {
        const [rid, rest] = take(a);
        return s.routes.patch(rid, await dto(PatchRouteDto, rest), c.actor);
      },
    },
    {
      name: 'create_policy',
      title: 'Create policy',
      description: 'Creates an allow rule: sources may reach destinations on the given services.',
      scope: 'write',
      inputSchema: obj(policyProps, ['name', 'sources', 'destinations', 'services']),
      run: async (a, c) => s.policies.create(await dto(PolicyInputDto, a), c.actor, c.principal.user.id),
    },
    {
      name: 'update_policy',
      title: 'Update policy',
      description: 'Changes a policy. Lists given here replace the existing ones.',
      scope: 'write',
      inputSchema: obj({ id: id('Policy'), ...policyProps }, ['id']),
      run: async (a, c) => {
        const [pid, rest] = take(a);
        return s.policies.update(pid, await dto(PatchPolicyDto, rest), c.actor);
      },
    },
    {
      name: 'delete_policy',
      title: 'Delete policy',
      description: 'Deletes a policy. Connections it allowed are blocked right away.',
      scope: 'write',
      destructive: true,
      inputSchema: obj({ id: id('Policy') }, ['id']),
      run: async (a, c) => (await s.policies.remove(uuid(a), c.actor), done),
    },
    {
      name: 'update_gateway',
      title: 'Update gateway',
      description: 'Renames a gateway or changes the public endpoint (host:port) clients connect to.',
      scope: 'write',
      inputSchema: obj({ id: id('Gateway'), name: str('Display name, 1-63 chars'), endpoint: str('host:port, e.g. vpn.example.org:51820') }, ['id']),
      run: async (a, c) => {
        const [gid, rest] = take(a);
        return s.gateways.update(gid, await dto(UpdateGatewayDto, rest), c.actor);
      },
    },
    {
      name: 'create_enrollment_key',
      title: 'Create enrollment key',
      description:
        'Creates a key to enroll a machine (`wrn up --key …`) or a gateway. The response contains the secret token once; hand it to the user, do not store it elsewhere.',
      scope: 'write',
      inputSchema: obj(
        {
          kind: oneOf(['machine', 'gateway'], 'What the key enrolls'),
          name: str('Label, 1-100 chars'),
          networkId: id('Network (machines)'),
          segmentId: id('Segment (machines, optional)'),
          reusable: bool('May be used more than once'),
          maxUses: int('Limit for reusable keys', { minimum: 1 }),
          tags: list(name('Tag'), 'Tags for enrolled machines'),
          ephemeral: bool('Enrolled machines are removed after being offline for a while'),
          expiresAt: str('ISO 8601 expiry', { format: 'date-time' }),
        },
        ['kind', 'name', 'reusable'],
      ),
      run: async (a, c) => s.enrollment.create(await dto(CreateEnrollmentKeyDto, a), c.actor, c.principal.user.id),
    },
    {
      name: 'revoke_enrollment_key',
      title: 'Revoke enrollment key',
      description: 'Revokes an enrollment key (already enrolled machines stay).',
      scope: 'write',
      destructive: true,
      inputSchema: obj({ id: id('Enrollment key') }, ['id']),
      run: async (a, c) => (await s.enrollment.revoke(uuid(a), c.actor), done),
    },

    // ── identity (API keys need the 'admin' scope) ───────────────────────────
    {
      name: 'create_user',
      title: 'Create user',
      description: 'Creates a local user. Without a password the user signs in through OIDC.',
      scope: 'admin',
      inputSchema: obj({ email: str('Email address', { format: 'email' }), ...userProps }, ['email', 'displayName', 'role']),
      run: async (a, c) => s.users.create(await dto(CreateUserDto, a), c.actor),
    },
    {
      name: 'update_user',
      title: 'Update user',
      description: 'Changes name, role, status (approve pending users with status "active", block with "disabled"), password or groups.',
      scope: 'admin',
      inputSchema: obj(
        { id: id('User'), ...userProps, status: oneOf(['active', 'pending', 'disabled'], 'Status'), groupIds: list(id('Group'), 'Groups (replaces the list)') },
        ['id'],
      ),
      run: async (a, c) => {
        const [uid, rest] = take(a);
        return s.users.update(uid, await dto(UpdateUserDto, rest), c.actor);
      },
    },
    {
      name: 'delete_user',
      title: 'Delete user',
      description: "Deletes a user and their devices. You can't delete yourself or the last admin.",
      scope: 'admin',
      destructive: true,
      inputSchema: obj({ id: id('User') }, ['id']),
      run: async (a, c) => (await s.users.remove(uuid(a), c.actor, c.principal), done),
    },
    {
      name: 'create_group',
      title: 'Create group',
      description: 'Creates a user group (usable in policies and as device group of a network).',
      scope: 'admin',
      inputSchema: obj({ name: str('Name, 1-100 chars'), description: str('Free text, max 500 chars') }, ['name']),
      run: async (a, c) => s.users.createGroup(await dto(CreateGroupDto, a), c.actor),
    },
    {
      name: 'update_group',
      title: 'Update group',
      description: 'Renames a group or changes its description.',
      scope: 'admin',
      inputSchema: obj({ id: id('Group'), name: str('Name, 1-100 chars'), description: str('Free text, max 500 chars') }, ['id']),
      run: async (a, c) => {
        const [gid, rest] = take(a);
        return s.users.updateGroup(gid, await dto(UpdateGroupDto, rest), c.actor);
      },
    },
    {
      name: 'set_group_members',
      title: 'Set group members',
      description: 'Replaces the members of a group.',
      scope: 'admin',
      inputSchema: obj({ id: id('Group'), userIds: list(id('User'), 'All members') }, ['id', 'userIds']),
      run: async (a, c) => {
        const [gid, rest] = take(a);
        return s.users.setMembers(gid, (await dto(GroupMembersDto, rest)).userIds, c.actor);
      },
    },
    {
      name: 'delete_group',
      title: 'Delete group',
      description: 'Deletes a group. Policies that reference it stop matching.',
      scope: 'admin',
      destructive: true,
      inputSchema: obj({ id: id('Group') }, ['id']),
      run: async (a, c) => (await s.users.removeGroup(uuid(a), c.actor), done),
    },
  ];
}
