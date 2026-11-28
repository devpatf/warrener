import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { KYSELY, Db } from '../src/database/database.module';
import { PeersService } from '../src/peers/peers.service';
import { Agent, createApp, createNetwork, deviceLogin, enrollGateway, enrollMachine, setupAdmin, wgKey } from './helpers';

describe('agent API: enrollment → netmap long-poll (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;
  let net: { id: string; ipv4Cidr: string; ipv6Cidr: string };
  let gw: { gatewayId: string; token: string };
  let key: string;
  let cobalt: { peerId: string; token: string; ipv4: string };
  let hydra: { peerId: string; token: string; ipv4: string };
  const http = () => request(app.getHttpServer());
  const netmap = (token: string, hash?: string) => http().get(`/api/agent/v1/netmap${hash ? `?hash=${hash}` : ''}`).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    app = await createApp();
    admin = await setupAdmin(app);
    net = await createNetwork(admin, 'home');
  });
  afterAll(async () => {
    await app.close();
  });

  it('allocates dual-stack prefixes and default segments', async () => {
    expect(net.ipv4Cidr).toBe('100.64.0.0/16');
    expect(net.ipv6Cidr).toMatch(/^fd[0-9a-f]{2}:[0-9a-f]{1,4}:[0-9a-f]{1,4}:100::\/56$/);
    const segs = await admin.get(`/api/v1/networks/${net.id}/segments`).expect(200);
    expect(segs.body.items.map((s: { name: string; ipv4Cidr: string }) => `${s.name}=${s.ipv4Cidr}`)).toEqual(['devices=100.64.1.0/24', 'machines=100.64.2.0/24']);
    const lab = await createNetwork(admin, 'lab');
    expect(lab.ipv4Cidr).toBe('100.65.0.0/16');
    const clash = await admin.post('/api/v1/networks').send({ name: 'x', slug: 'x', ipv4Cidr: '100.64.128.0/17' }).expect(409);
    expect(clash.body.code).toBe('PREFIX_OVERLAP');
    await admin.post('/api/v1/networks').send({ name: 'x', slug: 'x', ipv4Cidr: '100.64.1.0/16' }).expect(400);
  });

  it('enrolls a gateway and machines with keys', async () => {
    gw = await enrollGateway(app, admin);
    expect(gw.token).toMatch(/^wgt_/);
    const k = await admin.post('/api/v1/enrollment-keys').send({ kind: 'machine', name: 'servers', networkId: net.id, reusable: true, tags: ['server', 'monitoring'] }).expect(201);
    expect(k.body.token).toMatch(/^wek_/);
    expect(k.body.prefix).toBe(k.body.token.slice(0, 8));
    key = k.body.token;
    cobalt = await enrollMachine(app, key, 'cobalt.lan', { tags: ['server'] });
    expect(cobalt).toMatchObject({ name: 'cobalt', ipv4: '100.64.2.1' });
    expect(cobalt.token).toMatch(/^wpt_/);
    hydra = await enrollMachine(app, key, 'hydra', { tags: ['monitoring'] });
    expect(hydra.ipv4).toBe('100.64.2.2');
    const dup = await enrollMachine(app, key, 'cobalt');
    expect(dup.name).toBe('cobalt-2');
    const bad = await http().post('/api/agent/v1/enroll').send({ enrollmentKey: key, publicKey: wgKey(), hostname: 'x', tags: ['root'] }).expect(403);
    expect(bad.body.code).toBe('TAGS_NOT_ALLOWED');
    const inv = await http().post('/api/agent/v1/enroll').send({ enrollmentKey: 'wek_nope', publicKey: wgKey(), hostname: 'x' }).expect(401);
    expect(inv.body.code).toBe('INVALID_ENROLLMENT_KEY');
    const one = await admin.post('/api/v1/enrollment-keys').send({ kind: 'machine', name: 'once', networkId: net.id, reusable: false }).expect(201);
    await enrollMachine(app, one.body.token, 'once');
    await http().post('/api/agent/v1/enroll').send({ enrollmentKey: one.body.token, publicKey: wgKey(), hostname: 'twice' }).expect(401);
  });

  it('serves PeerMap and GatewayMap with a stable hash', async () => {
    const a = await netmap(cobalt.token).expect(200);
    expect(a.body.kind).toBe('peer');
    expect(a.body.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.body.map.interface.addresses[0]).toBe('100.64.2.1/32');
    expect(a.body.map.gateway.endpoint).toBe('gw.example.org:51820');
    expect(a.body.map.gateway.allowedIPs).toEqual(expect.arrayContaining(['100.64.0.1/32']));
    const b = await netmap(cobalt.token).expect(200);
    expect(b.body.hash).toBe(a.body.hash);
    const g = await netmap(gw.token).expect(200);
    expect(g.body.kind).toBe('gateway');
    expect(g.body.map.peers.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['cobalt', 'hydra']));
    expect(g.body.map.dns.zones[0].records).toEqual(expect.arrayContaining([{ name: 'cobalt', type: 'A', value: '100.64.2.1' }]));
  });

  it('holds the long-poll and returns 304 when nothing changes', async () => {
    const a = await netmap(cobalt.token).expect(200);
    const t0 = Date.now();
    await netmap(cobalt.token, a.body.hash).expect(304);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
  });

  it('wakes only callers whose map changed', async () => {
    const c = await netmap(cobalt.token).expect(200);
    const h = await netmap(hydra.token).expect(200);
    const t0 = Date.now();
    const pc = netmap(cobalt.token, c.body.hash).then((r) => ({ r, t: Date.now() - t0 }));
    const ph = netmap(hydra.token, h.body.hash).then((r) => ({ r, t: Date.now() - t0 }));
    await new Promise((r) => setTimeout(r, 200));
    // monitoring → cobalt:9100 changes cobalt's AllowedIPs and hydra's
    const lab = (await admin.get('/api/v1/networks').expect(200)).body.items.find((n: { slug: string }) => n.slug === 'lab');
    await admin.post(`/api/v1/networks/${lab.id}/dns-records`).send({ name: 'x', type: 'A', value: '10.0.0.1' }).expect(201); // unrelated to peers
    await admin.post('/api/v1/policies').send({ name: 'mon', sources: [{ type: 'peer', id: hydra.peerId }], destinations: [{ type: 'peer', id: cobalt.peerId }], services: [{ protocol: 'tcp', ports: '9100' }] }).expect(201);
    const [rc, rh] = await Promise.all([pc, ph]);
    expect(rc.r.status).toBe(200);
    expect(rh.r.status).toBe(200);
    expect(rc.t).toBeLessThan(1200);
    expect(rc.r.body.map.gateway.allowedIPs).toContain(`${hydra.ipv4}/32`);
    expect(rh.r.body.map.gateway.allowedIPs).toContain(`${cobalt.ipv4}/32`);

    // A change that does not touch cobalt's map must not wake it.
    const c2 = await netmap(cobalt.token).expect(200);
    const pending = netmap(cobalt.token, c2.body.hash);
    await new Promise((r) => setTimeout(r, 100));
    await admin.post(`/api/v1/networks/${lab.id}/dns-records`).send({ name: 'y', type: 'A', value: '10.0.0.2' }).expect(201);
    expect((await pending).status).toBe(304);
  });

  it('gateway map carries the firewall rule', async () => {
    const g = await netmap(gw.token).expect(200);
    expect(g.body.map.firewall.rules).toEqual([
      expect.objectContaining({ name: 'mon', src4: [`${hydra.ipv4}/32`], dst4: [`${cobalt.ipv4}/32`], services: [{ protocol: 'tcp', ports: '9100' }] }),
    ]);
  });

  it('status reports update handshakes, rates, online state and policy hits', async () => {
    const pk = (await admin.get(`/api/v1/peers/${cobalt.peerId}`).expect(200)).body.publicKey;
    const pol = (await admin.get('/api/v1/policies').expect(200)).body.items[0];
    const st = (rx: number) =>
      http()
        .post('/api/agent/v1/status')
        .set('Authorization', `Bearer ${gw.token}`)
        .send({ appliedRevision: 3, appliedHash: 'abc', version: '0.1.0', uptimeSeconds: 5, wg: [{ publicKey: pk, lastHandshake: new Date().toISOString(), rxBytes: rx, txBytes: 10 }], policyCounters: [{ policyId: pol.id, packets: 42, bytes: 4200 }] })
        .expect(204);
    await st(1000);
    await new Promise((r) => setTimeout(r, 300));
    await st(4000);
    const p = (await admin.get(`/api/v1/peers/${cobalt.peerId}`).expect(200)).body;
    expect(p.online).toBe(true);
    expect(p.txBytes).toBe(4000); // gateway rx = peer tx
    expect(p.rxBytes).toBe(10);
    const ov = (await admin.get('/api/v1/overview').expect(200)).body;
    expect(ov.counts.peersOnline).toBe(1);
    expect(ov.topology.peers.find((x: { id: string }) => x.id === cobalt.peerId).txRate).toBeGreaterThan(0);
    expect(ov.gateway.online).toBe(true);
    expect((await admin.get(`/api/v1/policies/${pol.id}`).expect(200)).body.hits).toBe(42);
    await http().post('/api/agent/v1/status').set('Authorization', `Bearer ${cobalt.token}`).send({ appliedRevision: 3, version: '0.1.1' }).expect(204);
    expect((await admin.get(`/api/v1/peers/${cobalt.peerId}`).expect(200)).body.version).toBe('0.1.1');
  });

  it('routes: advertise → pending → approve → in maps; overlap rejected', async () => {
    const r = await http().put('/api/agent/v1/routes').set('Authorization', `Bearer ${hydra.token}`).send({ advertise: [{ cidr: '192.168.1.0/24' }, { cidr: '10.20.0.0/24', mode: 'routed' }] }).expect(200);
    expect(r.body.routes.map((x: { cidr: string; status: string }) => `${x.cidr}:${x.status}`).sort()).toEqual(['10.20.0.0/24:pending', '192.168.1.0/24:pending']);
    await http().put('/api/agent/v1/routes').set('Authorization', `Bearer ${hydra.token}`).send({ advertise: [{ cidr: '100.64.9.0/24' }] }).expect(400);
    await http().put('/api/agent/v1/routes').set('Authorization', `Bearer ${hydra.token}`).send({ advertise: [{ cidr: '192.168.1.1/24' }] }).expect(400);
    const lanRoute = r.body.routes.find((x: { cidr: string }) => x.cidr === '192.168.1.0/24');
    const g0 = await netmap(gw.token).expect(200);
    const waiting = netmap(gw.token, g0.body.hash);
    await new Promise((res) => setTimeout(res, 100));
    await admin.post(`/api/v1/routes/${lanRoute.id}/approve`).expect(200);
    const g = await waiting.expect(200);
    expect(g.body.map.peers.find((p: { name: string }) => p.name === 'hydra').allowedIPs).toContain('192.168.1.0/24');
    const pm = await netmap(hydra.token).expect(200);
    expect(pm.body.map.routes.advertise).toEqual(expect.arrayContaining([{ cidr: '192.168.1.0/24', mode: 'masquerade', status: 'approved' }]));
    // cobalt advertises an overlapping LAN: approve must fail
    const r2 = await http().put('/api/agent/v1/routes').set('Authorization', `Bearer ${cobalt.token}`).send({ advertise: [{ cidr: '192.168.1.128/25' }] }).expect(200);
    const ov = await admin.post(`/api/v1/routes/${r2.body.routes[0].id}/approve`).expect(409);
    expect(ov.body.code).toBe('ROUTE_OVERLAP');
    // withdrawing removes it
    await http().put('/api/agent/v1/routes').set('Authorization', `Bearer ${cobalt.token}`).send({ advertise: [] }).expect(200, { routes: [] });
  });

  it('disabling a peer ends its waiting long-poll with 401 PEER_DISABLED', async () => {
    const h = await netmap(hydra.token).expect(200);
    const waiting = netmap(hydra.token, h.body.hash);
    await new Promise((r) => setTimeout(r, 100));
    await admin.post(`/api/v1/peers/${hydra.peerId}/disable`).expect(200);
    const r = await waiting.expect(401);
    expect(r.body.code).toBe('PEER_DISABLED');
    await admin.post(`/api/v1/peers/${hydra.peerId}/enable`).expect(200);
    await netmap(hydra.token).expect(200);
  });

  it('device sessions: connect, renew by key, end; 401 codes', async () => {
    const g = await admin.post('/api/v1/groups').send({ name: 'devs' }).expect(201);
    await admin.patch(`/api/v1/networks/${net.id}`).send({ deviceGroupIds: [g.body.id], deviceSessionTtlSeconds: 3600 }).expect(200);
    const tok = await deviceLogin(app, admin);
    const key = wgKey();
    const bearer = `Bearer ${tok.access_token}`;
    await http().post('/api/agent/v1/devices').set('Authorization', bearer).send({ publicKey: 'bad', hostname: 'x', os: 'linux', version: '1' }).expect(400);
    const d1 = await http().post('/api/agent/v1/devices').set('Authorization', bearer).send({ networkId: net.id, publicKey: key, hostname: 'Ada-Laptop', os: 'linux', version: '0.1.0' }).expect(201);
    expect(d1.body).toMatchObject({ name: 'ada-laptop', ipv4: '100.64.1.1', networkId: net.id });
    expect(Date.parse(d1.body.expiresAt) - Date.now()).toBeGreaterThan(3500_000);
    const pm = await netmap(d1.body.token).expect(200);
    expect(pm.body.map.expiresAt).toBe(d1.body.expiresAt);
    const d2 = await http().post('/api/agent/v1/devices').set('Authorization', bearer).send({ networkId: net.id, publicKey: key, hostname: 'Ada-Laptop', os: 'linux', version: '0.1.0' }).expect(201);
    expect(d2.body.peerId).toBe(d1.body.peerId);
    expect(d2.body.token).not.toBe(d1.body.token);
    expect((await netmap(d1.body.token).expect(401)).body.code).toBe('TOKEN_REVOKED');
    const mine = await admin.get('/api/v1/me/devices').expect(200);
    expect(mine.body.items.map((p: { id: string }) => p.id)).toEqual([d1.body.peerId]);
    const g0 = await netmap(gw.token).expect(200);
    expect(g0.body.map.peers.find((p: { name: string }) => p.name === 'ada-laptop').expiresAt).toBe(d2.body.expiresAt);
    await http().delete('/api/agent/v1/devices/self').set('Authorization', `Bearer ${d2.body.token}`).expect(204);
    expect((await netmap(d2.body.token).expect(401)).body.code).toBe('TOKEN_REVOKED');
    const p = (await admin.get(`/api/v1/peers/${d1.body.peerId}`).expect(200)).body;
    expect(p.status).toBe('expired');
    // cookie sessions cannot create devices
    expect((await admin.post('/api/agent/v1/devices').send({ publicKey: wgKey(), hostname: 'x', os: 'l', version: '1' }).expect(401)).body.code).toBe('OAUTH_REQUIRED');
    // a machine key cannot be reused as a device key
    const pk = (await admin.get(`/api/v1/peers/${cobalt.peerId}`).expect(200)).body.publicKey;
    expect((await http().post('/api/agent/v1/devices').set('Authorization', bearer).send({ publicKey: pk, hostname: 'x', os: 'l', version: '1' }).expect(409)).body.code).toBe('PUBLIC_KEY_IN_USE');
  });

  it('members may only join networks of their groups', async () => {
    const u = await admin.post('/api/v1/users').send({ email: 'm@example.org', displayName: 'M', role: 'member', password: 'member-password' }).expect(201);
    const member = request.agent(app.getHttpServer()).set('X-Warrener-Client', 'web');
    await member.post('/api/v1/auth/login').send({ email: 'm@example.org', password: 'member-password' }).expect(200);
    const tok = await deviceLogin(app, member);
    const r = await http().post('/api/agent/v1/devices').set('Authorization', `Bearer ${tok.access_token}`).send({ publicKey: wgKey(), hostname: 'm', os: 'l', version: '1' }).expect(409);
    expect(r.body.code).toBe('NO_JOINABLE_NETWORK');
    const r2 = await http().post('/api/agent/v1/devices').set('Authorization', `Bearer ${tok.access_token}`).send({ networkId: net.id, publicKey: wgKey(), hostname: 'm', os: 'l', version: '1' }).expect(403);
    expect(r2.body.code).toBe('NOT_ALLOWED_IN_NETWORK');
    const g = (await admin.get('/api/v1/groups').expect(200)).body.items.find((x: { name: string }) => x.name === 'devs');
    await admin.put(`/api/v1/groups/${g.id}/members`).send({ userIds: [u.body.id] }).expect(200);
    const ok = await http().post('/api/agent/v1/devices').set('Authorization', `Bearer ${tok.access_token}`).send({ publicKey: wgKey(), hostname: 'm', os: 'l', version: '1' }).expect(201);
    expect(ok.body.networkId).toBe(net.id);
    expect((await member.get('/api/v1/networks?joinable=true').expect(200)).body.items.map((n: { id: string }) => n.id)).toEqual([net.id]);
    await member.delete(`/api/v1/me/devices/${ok.body.peerId}`).expect(204);
    await member.delete(`/api/v1/me/devices/${cobalt.peerId}`).expect(404);
  });

  it('deleting a machine releases its addresses with a cooldown', async () => {
    const m = await enrollMachine(app, key, 'temp');
    await admin.delete(`/api/v1/peers/${m.peerId}`).expect(204);
    const n = await enrollMachine(app, key, 'next');
    expect(n.ipv4).not.toBe(m.ipv4);
    await netmap(m.token).expect(401);
    await admin.delete(`/api/v1/networks/${net.id}`).expect(409);
  });

  it('the expiry sweeper ends sessions and wakes the gateway', async () => {
    const tok = await deviceLogin(app, admin);
    const d = await http().post('/api/agent/v1/devices').set('Authorization', `Bearer ${tok.access_token}`).send({ networkId: net.id, publicKey: wgKey(), hostname: 'short', os: 'l', version: '1' }).expect(201);
    const g0 = await netmap(gw.token).expect(200);
    expect(g0.body.map.peers.map((p: { name: string }) => p.name)).toContain('short');
    await app.get<Db>(KYSELY).updateTable('peers').set({ expires_at: new Date(Date.now() - 1000) }).where('id', '=', d.body.peerId).execute();
    const waiting = netmap(gw.token, g0.body.hash);
    await new Promise((r) => setTimeout(r, 100));
    expect(await app.get(PeersService).sweep()).toBeGreaterThanOrEqual(1);
    const g1 = await waiting.expect(200);
    expect(g1.body.map.peers.map((p: { name: string }) => p.name)).not.toContain('short');
    expect((await netmap(d.body.token).expect(401)).body.code).toBe('SESSION_EXPIRED');
    const audit = await admin.get(`/api/v1/audit?action=device.expire&targetId=${d.body.peerId}`).expect(200);
    expect(audit.body.total).toBe(1);
  });

  it('edits segments: name, purpose and prefixes (only while empty)', async () => {
    type Seg = { id: string; name: string; purpose: string; ipv4Cidr: string; ipv6Cidr: string };
    const segs = (await admin.get(`/api/v1/networks/${net.id}/segments`).expect(200)).body.items as Seg[];
    const devices = segs.find((s) => s.purpose === 'devices')!;
    const machines = segs.find((s) => s.purpose === 'machines')!;
    const v6base = net.ipv6Cidr.replace(/00::\/56$/, '');

    // machines has peers: rename works, prefixes don't.
    const renamed = await admin.patch(`/api/v1/segments/${machines.id}`).send({ name: 'servers' }).expect(200);
    expect(renamed.body).toMatchObject({ name: 'servers', ipv4Cidr: machines.ipv4Cidr });
    const busy = await admin.patch(`/api/v1/segments/${machines.id}`).send({ ipv4Cidr: '100.64.20.0/24' }).expect(409);
    expect(busy.body.code).toBe('PEERS_EXIST');
    // The only devices segment keeps its purpose.
    const last = await admin.patch(`/api/v1/segments/${devices.id}`).send({ purpose: 'custom' }).expect(409);
    expect(last.body.code).toBe('LAST_PURPOSE_SEGMENT');

    const lab = (await admin.post(`/api/v1/networks/${net.id}/segments`).send({ name: 'lab', purpose: 'custom' }).expect(201)).body as Seg;
    const moved = await admin
      .patch(`/api/v1/segments/${lab.id}`)
      .send({ name: 'lab2', purpose: 'machines', ipv4Cidr: '100.64.40.0/24', ipv6Cidr: `${v6base}28::/64` })
      .expect(200);
    expect(moved.body).toMatchObject({ name: 'lab2', purpose: 'machines', ipv4Cidr: '100.64.40.0/24', ipv6Cidr: `${v6base}28::/64` });
    expect((await admin.patch(`/api/v1/segments/${lab.id}`).send({ ipv4Cidr: machines.ipv4Cidr }).expect(409)).body.code).toBe('PREFIX_OVERLAP');
    expect((await admin.patch(`/api/v1/segments/${lab.id}`).send({ ipv4Cidr: '10.0.0.0/24' }).expect(400)).body.code).toBe('OUTSIDE_NETWORK');
    await admin.patch(`/api/v1/segments/${lab.id}`).send({ ipv4Cidr: '100.64.40.1/24' }).expect(400);
    // A second machines segment exists now, so the original one may become custom (and back).
    await admin.patch(`/api/v1/segments/${machines.id}`).send({ purpose: 'custom' }).expect(200);
    await admin.patch(`/api/v1/segments/${machines.id}`).send({ purpose: 'machines', name: 'machines' }).expect(200);
    await admin.delete(`/api/v1/segments/${lab.id}`).expect(204);
    const audit = await admin.get(`/api/v1/audit?action=segment.update&targetId=${lab.id}`).expect(200);
    expect(audit.body.total).toBe(1);
  });
});
