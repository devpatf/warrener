import { Controller, Get, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';

import { Db, KYSELY } from '../database/database.module';
import { GatewaysService } from '../gateways/gateways.service';
import { AuditService } from '../audit/audit.service';
import { effectiveStatus, isOnline } from '../peers/peers.view';
import { NetmapService } from '../netmap/netmap.service';
import { topologyFlows } from './flows';

@ApiTags('overview')
@Controller('api/v1/overview')
export class OverviewController {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly gateways: GatewaysService,
    private readonly audit: AuditService,
    private readonly netmap: NetmapService,
  ) {}

  @Get()
  async overview() {
    const [peers, networks, routes, policies, users, gws, recent, segments, state] = await Promise.all([
      this.db.selectFrom('peers').select(['id', 'name', 'kind', 'network_id', 'segment_id', 'status', 'expires_at', 'last_handshake_at', 'rx_rate', 'tx_rate', 'stats_at']).orderBy('name').execute(),
      this.db.selectFrom('networks').select(['id', 'name', 'color']).orderBy('created_at').execute(),
      this.db.selectFrom('routes').select(['status', (eb) => eb.fn.countAll<number>().as('c')]).groupBy('status').execute(),
      this.db.selectFrom('policies').select((eb) => eb.fn.countAll<number>().as('c')).executeTakeFirstOrThrow(),
      this.db.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('c')).executeTakeFirstOrThrow(),
      this.gateways.list(),
      this.audit.list({ limit: 10 }),
      this.db.selectFrom('segments').select(['id', 'network_id', 'name', 'purpose', 'ipv4_cidr', 'ipv6_cidr']).orderBy('ipv4_cidr').execute(),
      this.netmap.current(),
    ]);
    const now = Date.now();
    const rc = (s: string) => Number(routes.find((r) => r.status === s)?.c ?? 0);
    // Rates are only meaningful while samples are fresh (gateway reports every 15 s).
    const fresh = (at: Date | null) => !!at && now - at.getTime() < 60_000;
    return {
      counts: {
        peersOnline: peers.filter((p) => isOnline(p, now)).length,
        peersTotal: peers.length,
        devicesActive: peers.filter((p) => p.kind === 'device' && effectiveStatus(p, now) === 'active').length,
        machines: peers.filter((p) => p.kind === 'machine').length,
        routesApproved: rc('approved'),
        routesPending: rc('pending'),
        policies: Number(policies.c),
        users: Number(users.c),
      },
      gateway: gws.items[0],
      topology: {
        networks,
        segments: segments.map((s) => ({
          id: s.id,
          networkId: s.network_id,
          name: s.name,
          purpose: s.purpose,
          ipv4Cidr: s.ipv4_cidr,
          ipv6Cidr: s.ipv6_cidr,
        })),
        // Who may open connections to whom (segment/route level), from the compiled ruleset.
        flows: topologyFlows(state.snap, state.compiled),
        peers: peers.map((p) => ({
          id: p.id,
          name: p.name,
          kind: p.kind,
          networkId: p.network_id,
          segmentId: p.segment_id,
          online: isOnline(p, now),
          rxRate: fresh(p.stats_at) ? p.rx_rate : 0,
          txRate: fresh(p.stats_at) ? p.tx_rate : 0,
        })),
      },
      recentEvents: recent.items,
    };
  }
}

