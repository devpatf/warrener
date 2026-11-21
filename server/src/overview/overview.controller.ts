import { Controller, Get, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';

import { Db, KYSELY } from '../database/database.module';
import { GatewaysService } from '../gateways/gateways.service';
import { AuditService } from '../audit/audit.service';
import { effectiveStatus, isOnline } from '../peers/peers.view';

@ApiTags('overview')
@Controller('api/v1/overview')
export class OverviewController {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly gateways: GatewaysService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async overview() {
    const [peers, networks, routes, policies, users, gws, recent] = await Promise.all([
      this.db.selectFrom('peers').select(['id', 'name', 'kind', 'network_id', 'status', 'expires_at', 'last_handshake_at', 'rx_rate', 'tx_rate', 'stats_at']).orderBy('name').execute(),
      this.db.selectFrom('networks').select(['id', 'name', 'color']).orderBy('created_at').execute(),
      this.db.selectFrom('routes').select(['status', (eb) => eb.fn.countAll<number>().as('c')]).groupBy('status').execute(),
      this.db.selectFrom('policies').select((eb) => eb.fn.countAll<number>().as('c')).executeTakeFirstOrThrow(),
      this.db.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('c')).executeTakeFirstOrThrow(),
      this.gateways.list(),
      this.audit.list({ limit: 10 }),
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
        peers: peers.map((p) => ({
          id: p.id,
          name: p.name,
          kind: p.kind,
          networkId: p.network_id,
          online: isOnline(p, now),
          rxRate: fresh(p.stats_at) ? p.rx_rate : 0,
          txRate: fresh(p.stats_at) ? p.tx_rate : 0,
        })),
      },
      recentEvents: recent.items,
    };
  }
}

