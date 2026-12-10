import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Db, KYSELY } from '../database/database.module';
import { EventBus } from '../core/event-bus';
import { compile } from '../policies/compiler/compile';
import { CompiledRuleset, Selector, Service } from '../policies/compiler/types';
import { buildGatewayMap, buildPeerMap, GatewayMap, PeerMap } from './build';
import { mapHash } from './canonical';
import { Snapshot, isPeerActive } from './snapshot';

export type AgentKey = { type: 'gateway'; id: string } | { type: 'peer'; id: string };

export interface NetmapResponse {
  revision: number;
  hash: string;
  kind: 'peer' | 'gateway';
  map: PeerMap | GatewayMap;
}

interface State {
  revision: number;
  snap: Snapshot;
  compiled: CompiledRuleset;
  maps: Map<string, NetmapResponse | null>;
}

interface Waiter {
  key: AgentKey;
  hash: string;
  resolve: (r: NetmapResponse | 'gone' | null) => void;
}

const keyStr = (k: AgentKey) => `${k.type}:${k.id}`;

/**
 * Computes PeerMaps/GatewayMaps from a consistent DB snapshot (cached per
 * revision) and runs the long-poll waiter registry: on every revision event
 * only waiters whose map hash changed are woken.
 */
@Injectable()
export class NetmapService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Netmap');
  private state: State | null = null;
  private loading: Promise<State> | null = null;
  private readonly waiters = new Set<Waiter>();
  private unsubscribe: (() => void) | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly bus: EventBus,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.bus.on('revision', () => this.scheduleWake());
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    for (const w of this.waiters) w.resolve(null);
    this.waiters.clear();
  }

  async loadSnapshot(): Promise<Snapshot> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const rev = await trx.selectFrom('revisions').select('revision').where('id', '=', 1).executeTakeFirstOrThrow();
        const [networks, segments, peers, routes, policies, gateways, dns, members, users, exitNodes, exitProfiles] = await Promise.all([
          trx.selectFrom('networks').selectAll().execute(),
          trx.selectFrom('segments').selectAll().execute(),
          trx.selectFrom('peers').selectAll().execute(),
          trx.selectFrom('routes').selectAll().execute(),
          trx.selectFrom('policies').selectAll().execute(),
          trx.selectFrom('gateways').selectAll().execute(),
          trx.selectFrom('dns_records').selectAll().execute(),
          trx.selectFrom('group_members').selectAll().execute(),
          trx.selectFrom('users').select('id').where('status', '=', 'active').execute(),
          trx.selectFrom('exit_nodes').selectAll().execute(),
          trx.selectFrom('exit_profiles').selectAll().execute(),
        ]);
        const groupMembers: Record<string, string[]> = {};
        for (const m of members) (groupMembers[m.group_id] ??= []).push(m.user_id);
        return {
          now: Date.now(),
          revision: Number(rev.revision),
          networks: networks.map((n) => ({ id: n.id, name: n.name, slug: n.slug, ipv4Cidr: n.ipv4_cidr, ipv6Cidr: n.ipv6_cidr, dnsZone: n.dns_zone, mtu: n.mtu, color: n.color })),
          segments: segments.map((s) => ({ id: s.id, networkId: s.network_id, name: s.name, ipv4Cidr: s.ipv4_cidr, ipv6Cidr: s.ipv6_cidr })),
          peers: peers.map((p) => ({
            id: p.id,
            kind: p.kind,
            networkId: p.network_id,
            segmentId: p.segment_id,
            gatewayId: p.gateway_id,
            name: p.name,
            publicKey: p.public_key,
            ipv4: p.ipv4,
            ipv6: p.ipv6,
            tags: p.tags,
            userId: p.user_id,
            status: p.status,
            expiresAt: p.expires_at ? p.expires_at.toISOString() : null,
            exitProfileId: p.exit_profile_id,
          })),
          routes: routes.map((r) => ({ id: r.id, peerId: r.peer_id, networkId: r.network_id, cidr: r.cidr, mode: r.mode, status: r.status })),
          policies: policies.map((p) => ({
            id: p.id,
            name: p.name,
            enabled: p.enabled,
            sources: p.sources as Selector[],
            destinations: p.destinations as Selector[],
            services: p.services as Service[],
          })),
          gateways: gateways
            .filter((g) => !!g.public_key)
            .map((g) => ({ id: g.id, name: g.name, endpoint: g.endpoint, listenPort: g.listen_port, publicKey: g.public_key, createdAt: g.created_at.toISOString() })),
          dnsRecords: dns.map((d) => ({ networkId: d.network_id, name: d.name, type: d.type, value: d.value })),
          exitNodes: exitNodes.map((x) => ({ id: x.id, peerId: x.peer_id, networkId: x.network_id, slot: x.slot, status: x.status })),
          exitProfiles: exitProfiles.map((x) => ({
            id: x.id,
            name: x.name,
            description: x.description,
            rules: (x.rules as { services: Service[]; exitId: string | null }[]).map((r) => ({ services: r.services, exitId: r.exitId ?? null })),
            dnsExitId: x.dns_exit_id,
          })),
          groupMembers,
          activeUserIds: users.map((u) => u.id),
        };
      });
  }

  /** Current compiled state; recomputed only when the revision moved. */
  async current(): Promise<State> {
    const rev = await this.db.selectFrom('revisions').select('revision').where('id', '=', 1).executeTakeFirstOrThrow();
    const want = Number(rev.revision);
    for (;;) {
      if (this.state && this.state.revision >= want) return this.state;
      if (!this.loading) {
        this.loading = (async () => {
          const t0 = Date.now();
          const snap = await this.loadSnapshot();
          const st: State = { revision: snap.revision, snap, compiled: compile(snap), maps: new Map() };
          this.logger.debug(`compiled revision ${snap.revision} in ${Date.now() - t0} ms`);
          if (!this.state || this.state.revision <= st.revision) this.state = st;
          return st;
        })().finally(() => {
          this.loading = null;
        });
      }
      // A load that started before `want` was committed may return an older
      // revision: loop and load again rather than serve a stale map.
      const st = await this.loading;
      if (st.revision >= want) return st;
    }
  }

  private mapFor(st: State, key: AgentKey): NetmapResponse | null {
    const k = keyStr(key);
    if (st.maps.has(k)) return st.maps.get(k)!;
    let res: NetmapResponse | null = null;
    if (key.type === 'gateway') {
      const map = buildGatewayMap(st.snap, st.compiled, key.id);
      if (map) res = { revision: st.revision, hash: mapHash(map), kind: 'gateway', map };
    } else {
      const peer = st.snap.peers.find((p) => p.id === key.id);
      if (peer && isPeerActive(peer, st.snap)) {
        const map = buildPeerMap(st.snap, st.compiled, key.id);
        if (map) res = { revision: st.revision, hash: mapHash(map), kind: 'peer', map };
      }
    }
    st.maps.set(k, res);
    return res;
  }

  /** Map for an agent; null if the agent no longer exists / is inactive. */
  async forAgent(key: AgentKey): Promise<NetmapResponse | null> {
    return this.mapFor(await this.current(), key);
  }

  /**
   * Waits until the agent's map hash differs from `hash`. Resolves with the
   * new map, 'gone' (agent removed/inactive) or null on timeout/abort.
   */
  wait(key: AgentKey, hash: string, timeoutMs: number, signal?: AbortSignal): Promise<NetmapResponse | 'gone' | null> {
    return new Promise((resolve) => {
      let done = false;
      const w: Waiter = {
        key,
        hash,
        resolve: (r) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.waiters.delete(w);
          signal?.removeEventListener('abort', onAbort);
          resolve(r);
        },
      };
      const onAbort = () => w.resolve(null);
      const timer = setTimeout(() => w.resolve(null), timeoutMs);
      signal?.addEventListener('abort', onAbort);
      this.waiters.add(w);
      // Close the race between the caller's hash check and registration.
      void this.checkOne(w);
    });
  }

  waiterCount(): number {
    return this.waiters.size;
  }

  private scheduleWake(): void {
    if (this.wakeTimer) return;
    // Coalesce bursts of revisions.
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.wakeAll();
    }, 20);
  }

  private async checkOne(w: Waiter, st?: State): Promise<void> {
    try {
      const s = st ?? (await this.current());
      const m = this.mapFor(s, w.key);
      if (!m) w.resolve('gone');
      else if (m.hash !== w.hash) w.resolve(m);
    } catch (e) {
      this.logger.warn(`netmap wake failed: ${(e as Error).message}`);
    }
  }

  private async wakeAll(): Promise<void> {
    if (this.waiters.size === 0) {
      return;
    }
    const st = await this.current();
    for (const w of [...this.waiters]) await this.checkOne(w, st);
  }
}
