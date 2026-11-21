/**
 * Development seed: `npm run seed` wipes the dev database (never in production)
 * and creates realistic data through the real services. `npm run simulate`
 * then plays a gateway against a running server (status reports every 15 s
 * with growing counters and fresh handshakes), so the dashboard shows live data.
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { INestApplicationContext, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { sql } from 'kysely';
import { AppModule } from '../app.module';
import { loadConfig, validateConfig } from '../config/configuration';
import { runMigrations } from './migrator';
import { Db, KYSELY } from './database.module';
import { TxService } from '../core/tx.service';
import { AuthService } from '../auth/auth.service';
import { UsersService } from '../users/users.service';
import { NetworksService } from '../networks/networks.service';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { GatewaysService } from '../gateways/gateways.service';
import { PeersService } from '../peers/peers.service';
import { RoutesService } from '../routes/routes.service';
import { PoliciesService } from '../policies/policies.service';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../common/principal';

const STATE = path.join(__dirname, '..', '..', '.seed-state.json');
const ADMIN = { email: 'admin@warrener.local', password: 'warrener-admin' };
const wgKey = () => randomBytes(32).toString('base64');
const actor: Actor = { type: 'system', name: 'seed' };

async function seed(app: INestApplicationContext) {
  const db = app.get<Db>(KYSELY);
  const tx = app.get(TxService);
  const auth = app.get(AuthService);
  const users = app.get(UsersService);
  const networks = app.get(NetworksService);
  const keys = app.get(EnrollmentService);
  const gateways = app.get(GatewaysService);
  const peers = app.get(PeersService);
  const routes = app.get(RoutesService);
  const policies = app.get(PoliciesService);
  const audit = app.get(AuditService);

  // Wipe everything except the OAuth clients and the install-wide settings.
  await sql`TRUNCATE audit_events, policy_counters, policies, dns_records, routes, address_releases, peers, gateways,
    enrollment_keys, segments, network_device_groups, networks, oauth_refresh_tokens, oauth_device_codes, oauth_codes,
    oauth_requests, api_keys, web_sessions, group_members, groups, users, oidc_providers CASCADE`.execute(db);

  const admin = await auth.createLocal(ADMIN.email, 'Ada Admin', ADMIN.password, 'admin');
  const alice = await auth.createLocal('alice@warrener.local', 'Alice Example', 'alice-password', 'member');
  const bob = await auth.createLocal('bob@warrener.local', 'Bob Example', 'bob-password', 'member');
  await db.insertInto('users').values({ email: 'pending@warrener.local', display_name: 'Pat Pending', role: 'member', source: 'oidc', status: 'pending', locale: null }).execute();
  const admins = await users.createGroup({ name: 'Admins', description: 'Operators with SSH access' }, actor);
  const family = await users.createGroup({ name: 'Family', description: 'Home users' }, actor);
  await users.setMembers(admins.id, [admin.id, alice.id], actor);
  await users.setMembers(family.id, [bob.id, alice.id], actor);

  const home = await networks.create({ name: 'Home', slug: 'home', description: 'Home lab and family devices', color: 'teal', deviceGroupIds: [admins.id, family.id] }, actor);
  const lab = await networks.create({ name: 'Lab', slug: 'lab', description: 'Test machines', color: 'violet', deviceSessionTtlSeconds: 4 * 3600, deviceGroupIds: [admins.id] }, actor);
  await networks.createSegment(home.id, { name: 'iot', purpose: 'custom' }, actor);

  const gk = await keys.create({ kind: 'gateway', name: 'gateway bootstrap', reusable: false }, actor, admin.id);
  const gw = await tx.run((ctx) =>
    keys.consume(ctx.trx, gk.token).then((k) =>
      gateways.enroll(ctx, k, { publicKey: wgKey(), hostname: 'gw1', name: 'gw1', os: 'linux', version: '0.1.0', endpoint: 'gw.example.org:51820', listenPort: 51820 }, actor),
    ),
  );

  const homeKey = await keys.create({ kind: 'machine', name: 'home servers', networkId: home.id, reusable: true, tags: ['server', 'monitoring', 'nas', 'router', 'game'] }, actor, admin.id);
  const labKey = await keys.create({ kind: 'machine', name: 'lab machines', networkId: lab.id, reusable: true, tags: ['server', 'ci'] }, actor, admin.id);
  await keys.create({ kind: 'machine', name: 'one-shot ephemeral', networkId: lab.id, reusable: false, ephemeral: true, tags: ['ci'], expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString() }, actor, admin.id);

  const machines: { key: string; name: string; tags: string[]; routes?: string[] }[] = [
    { key: homeKey.token, name: 'cobalt', tags: ['server'] },
    { key: homeKey.token, name: 'hydra', tags: ['server', 'monitoring'] },
    { key: homeKey.token, name: 'puma', tags: ['nas', 'server'] },
    { key: homeKey.token, name: 'labedge', tags: ['server'] },
    { key: homeKey.token, name: 'labhub', tags: ['game'] },
    { key: homeKey.token, name: 'sierra', tags: ['monitoring'] },
    { key: homeKey.token, name: 'home-router', tags: ['router'], routes: ['192.168.1.0/24', '10.20.0.0/24'] },
    { key: labKey.token, name: 'labbox1', tags: ['server'] },
    { key: labKey.token, name: 'labbox2', tags: ['server'] },
    { key: labKey.token, name: 'ci-runner', tags: ['ci'] },
  ];
  const created: Record<string, string> = {};
  for (const m of machines) {
    const r = await tx.run(async (ctx) => {
      const k = await keys.consume(ctx.trx, m.key);
      const { peer } = await peers.createMachine(
        ctx,
        { networkId: k.network_id!, segmentId: k.segment_id!, name: m.name, hostname: `${m.name}.lan`, publicKey: wgKey(), os: 'linux', version: '0.1.0', tags: m.tags, ephemeral: false, enrollmentKeyId: k.id },
        actor,
      );
      if (m.routes) await routes.advertise(ctx, peer, m.routes.map((cidr) => ({ cidr })), { type: 'peer', id: peer.id, name: peer.name });
      return peer;
    });
    created[m.name] = r.id;
  }
  const routeRows = await db.selectFrom('routes').selectAll().execute();
  const lan = routeRows.find((r) => r.cidr === '192.168.1.0/24')!;
  await routes.approve(lan.id, actor, admin);
  await routes.patch(lan.id, { description: 'Home LAN' }, actor);

  // Devices (sessions), one of them already expired.
  await peers.connectDevice(alice, { networkId: home.id, publicKey: wgKey(), hostname: 'alice-laptop', os: 'linux', version: '0.1.0' });
  await peers.connectDevice(bob, { networkId: home.id, publicKey: wgKey(), hostname: 'bob-phone', os: 'android', version: '0.1.0' });
  const adminDev = await peers.connectDevice(admin, { networkId: lab.id, publicKey: wgKey(), hostname: 'ada-desktop', os: 'linux', version: '0.1.0' });
  await peers.connectDevice(admin, { networkId: home.id, publicKey: wgKey(), hostname: 'ada-laptop', os: 'linux', version: '0.1.0' });
  await db.updateTable('peers').set({ expires_at: new Date(Date.now() - 3600_000), status: 'expired' }).where('id', '=', adminDev.peerId).execute();
  await peers.setDisabled(created['labhub'], true, actor);

  await networks.createDnsRecord(home.id, { name: 'nas', type: 'A', value: '192.168.1.20' }, actor);
  await networks.createDnsRecord(home.id, { name: 'grafana', type: 'CNAME', value: 'hydra.home.warrener.internal' }, actor);

  const pol = [
    { name: 'admins-ssh', description: 'Admins may SSH into servers', sources: [{ type: 'group', id: admins.id }], destinations: [{ type: 'tag', value: 'server' }], services: [{ protocol: 'tcp', ports: '22' }] },
    { name: 'monitoring', description: 'Prometheus scrapes node exporters', sources: [{ type: 'tag', value: 'monitoring' }], destinations: [{ type: 'tag', value: 'server' }], services: [{ protocol: 'tcp', ports: '9100' }, { protocol: 'icmp' }] },
    { name: 'home-to-lab', description: 'Home network may reach the lab', sources: [{ type: 'network', id: home.id }], destinations: [{ type: 'network', id: lab.id }], services: [{ protocol: 'any' }] },
    { name: 'family-nas', description: 'SMB to the NAS in the home LAN', sources: [{ type: 'group', id: family.id }], destinations: [{ type: 'cidr', value: '192.168.1.20/32' }], services: [{ protocol: 'tcp', ports: '445' }] },
    { name: 'web', description: 'Everyone may browse the servers', sources: [{ type: 'any' }], destinations: [{ type: 'tag', value: 'server' }], services: [{ protocol: 'tcp', ports: '80,443' }] },
    { name: 'ci-deploy', description: 'CI deploys to lab servers (disabled)', enabled: false, sources: [{ type: 'tag', value: 'ci' }], destinations: [{ type: 'tag', value: 'server' }], services: [{ protocol: 'tcp', ports: '22' }, { protocol: 'tcp', ports: '8000-8100' }] },
  ];
  for (const p of pol) await policies.create(p as never, actor, admin.id);

  // Fake handshake stats so the dashboard is lively right away.
  const all = await db.selectFrom('peers').selectAll().where('status', '=', 'active').execute();
  let i = 0;
  for (const p of all) {
    i++;
    const online = i % 4 !== 0;
    await db
      .updateTable('peers')
      .set({
        last_handshake_at: new Date(Date.now() - (online ? 20_000 + i * 3000 : 3600_000 * i)),
        last_seen_at: new Date(Date.now() - (online ? 10_000 : 3600_000 * i)),
        rx_bytes: 1_000_000 * i + Math.floor(Math.random() * 1e6),
        tx_bytes: 700_000 * i + Math.floor(Math.random() * 1e6),
        rx_rate: online ? Math.round(Math.random() * 50_000) : 0,
        tx_rate: online ? Math.round(Math.random() * 30_000) : 0,
        stats_at: new Date(),
        endpoint: `203.0.113.${10 + i}:${40000 + i}`,
      })
      .where('id', '=', p.id)
      .execute();
  }
  const polRows = await db.selectFrom('policies').select('id').where('enabled', '=', true).execute();
  for (const p of polRows) {
    await db.insertInto('policy_counters').values({ policy_id: p.id, gateway_id: gw.gatewayId, packets: Math.floor(Math.random() * 50_000), bytes: Math.floor(Math.random() * 5e7) }).execute();
  }
  await db.updateTable('gateways').set({ last_seen_at: new Date(), version: '0.1.0', applied_revision: await tx.currentRevision() }).execute();
  for (const u of [admin, alice]) {
    await audit.record(null, { type: 'user', id: u.id, name: u.email, ip: '192.0.2.10' }, 'auth.login', { type: 'user', id: u.id, name: u.email }, { method: 'local' });
  }
  await audit.record(null, { type: 'system', ip: '198.51.100.7' }, 'auth.login_failed', { type: 'user', name: 'mallory@example.org' }, { reason: 'invalid_credentials' });

  fs.writeFileSync(STATE, JSON.stringify({ gatewayToken: gw.token }, null, 2), { mode: 0o600 });
  const log = new Logger('Seed');
  log.log(`Seeded. Admin login: ${ADMIN.email} / ${ADMIN.password} (members: alice@warrener.local / alice-password, bob@warrener.local / bob-password)`);
  log.log(`Enrollment keys (machine): home=${homeKey.token}  lab=${labKey.token}`);
  log.log('Run `npm run simulate` against a running server for live gateway stats.');
}

/** Plays the seeded gateway: POST /status every 15 s with growing counters. */
async function simulate() {
  const cfg = loadConfig();
  if (!fs.existsSync(STATE)) throw new Error('Run npm run seed first');
  const { gatewayToken } = JSON.parse(fs.readFileSync(STATE, 'utf8')) as { gatewayToken: string };
  const base = process.env.SIMULATE_URL ?? `http://127.0.0.1:${cfg.port}`;
  const counters = new Map<string, { rx: number; tx: number; speed: number }>();
  const { createDb } = await import('./database.module');
  const db = createDb();
  const log = new Logger('Simulate');
  const started = Date.now();
  for (;;) {
    const ps = await db.selectFrom('peers').select(['public_key', 'name', 'endpoint']).where('status', '=', 'active').execute();
    const pols = await db.selectFrom('policies').select('id').where('enabled', '=', true).execute();
    const wg = ps.map((p, i) => {
      const c = counters.get(p.public_key) ?? { rx: 1e6 * (i + 1), tx: 5e5 * (i + 1), speed: i % 5 === 4 ? 0 : 2000 + Math.random() * 80_000 };
      c.rx += Math.floor(c.speed * 15 * (0.5 + Math.random()));
      c.tx += Math.floor(c.speed * 9 * (0.5 + Math.random()));
      counters.set(p.public_key, c);
      return {
        publicKey: p.public_key,
        ...(c.speed > 0 ? { lastHandshake: new Date(Date.now() - Math.floor(Math.random() * 100_000)).toISOString() } : {}),
        rxBytes: c.rx,
        txBytes: c.tx,
        endpoint: p.endpoint ?? undefined,
      };
    });
    const res = await fetch(`${base}/api/agent/v1/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayToken}` },
      body: JSON.stringify({
        appliedRevision: Number((await db.selectFrom('revisions').select('revision').executeTakeFirstOrThrow()).revision),
        version: '0.1.0-sim',
        uptimeSeconds: Math.floor((Date.now() - started) / 1000),
        wg,
        policyCounters: pols.map((p, i) => ({ policyId: p.id, packets: Math.floor((Date.now() - started) / 100) * (i + 1), bytes: Math.floor((Date.now() - started) * 50 * (i + 1)) })),
      }),
    });
    log.log(`status → ${res.status} (${wg.length} peers)`);
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

async function main() {
  const cfg = loadConfig();
  if (process.argv.includes('--simulate')) return simulate();
  if (cfg.production) throw new Error('Refusing to seed a production database');
  validateConfig(cfg);
  await runMigrations(cfg.databaseUrl, 'up', () => undefined);
  process.env.NODE_ENV = 'test'; // no background sweeper while seeding
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn', 'log'] });
  try {
    await seed(app);
  } finally {
    await app.close();
  }
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(e);
    process.exit(1);
  },
);
