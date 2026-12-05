import { INestApplication } from '@nestjs/common';
import * as http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { Agent, createApp, createNetwork, deviceLogin, enrollGateway, enrollMachine, setupAdmin, wgKey } from './helpers';

describe('policies and policy tester (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;
  let net: { id: string };
  let web1: { peerId: string; token: string; ipv4: string };
  let db1: { peerId: string; token: string; ipv4: string };
  let router: { peerId: string; token: string; ipv4: string };
  let adminsGroup: string;
  let adminUser: string;

  beforeAll(async () => {
    app = await createApp();
    admin = await setupAdmin(app);
    net = await createNetwork(admin, 'home');
    await enrollGateway(app, admin);
    const k = (await admin.post('/api/v1/enrollment-keys').send({ kind: 'machine', name: 'k', networkId: net.id, reusable: true, tags: ['web', 'db', 'router'] }).expect(201)).body.token;
    web1 = await enrollMachine(app, k, 'web1', { tags: ['web'] });
    db1 = await enrollMachine(app, k, 'db1', { tags: ['db'] });
    router = await enrollMachine(app, k, 'router', { tags: ['router'], advertiseRoutes: ['192.168.1.0/24'] });
    const route = (await admin.get('/api/v1/routes?status=pending').expect(200)).body.items[0];
    await admin.post(`/api/v1/routes/${route.id}/approve`).expect(200);
    adminsGroup = (await admin.post('/api/v1/groups').send({ name: 'Admins' }).expect(201)).body.id;
    adminUser = (await admin.get('/api/v1/auth/me').expect(200)).body.user.id;
    await admin.put(`/api/v1/groups/${adminsGroup}/members`).send({ userIds: [adminUser] }).expect(200);
  });
  afterAll(async () => {
    await app.close();
  });

  it('validates selectors, services and references', async () => {
    const base = { name: 'p', sources: [{ type: 'any' }], destinations: [{ type: 'tag', value: 'db' }], services: [{ protocol: 'tcp', ports: '5432' }] };
    await admin.post('/api/v1/policies').send({ ...base, services: [{ protocol: 'tcp', ports: '0' }] }).expect(400);
    await admin.post('/api/v1/policies').send({ ...base, services: [{ protocol: 'icmp', ports: '1' }] }).expect(400);
    await admin.post('/api/v1/policies').send({ ...base, sources: [{ type: 'tag' }] }).expect(400);
    await admin.post('/api/v1/policies').send({ ...base, sources: [] }).expect(400);
    const unknown = await admin.post('/api/v1/policies').send({ ...base, sources: [{ type: 'peer', id: '00000000-0000-4000-8000-000000000000' }] }).expect(400);
    expect(unknown.body.code).toBe('UNKNOWN_SELECTOR_TARGET');
    const cidr = await admin.post('/api/v1/policies').send({ ...base, destinations: [{ type: 'cidr', value: '10.9.9.0/24' }] }).expect(400);
    expect(cidr.body.code).toBe('CIDR_NOT_IN_ROUTE');
    await admin.post('/api/v1/policies').send({ ...base, destinations: [{ type: 'cidr', value: '192.168.1.20/32' }] }).expect(201);
    expect((await admin.post('/api/v1/policies').send(base).expect(409)).body.code).toBe('NAME_TAKEN');
  });

  it('declarative apply creates, updates and prunes by name', async () => {
    const policies = [
      { name: 'web-to-db', sources: [{ type: 'tag', value: 'web' }], destinations: [{ type: 'tag', value: 'db' }], services: [{ protocol: 'tcp', ports: '5432' }] },
      { name: 'admins-ssh', sources: [{ type: 'group', id: adminsGroup }], destinations: [{ type: 'any' }], services: [{ protocol: 'tcp', ports: '22' }] },
      { name: 'lan-web', sources: [{ type: 'cidr', value: '192.168.1.0/24' }], destinations: [{ type: 'peer', id: web1.peerId }], services: [{ protocol: 'tcp', ports: '80,443' }] },
    ];
    const r1 = await admin.put('/api/v1/policies').send({ policies, prune: true }).expect(200);
    expect(r1.body).toEqual({ created: ['web-to-db', 'admins-ssh', 'lan-web'], updated: [], deleted: ['p'] });
    const r2 = await admin.put('/api/v1/policies').send({ policies, prune: true }).expect(200);
    expect(r2.body).toEqual({ created: [], updated: [], deleted: [] });
    policies[0].services = [{ protocol: 'tcp', ports: '5432,6432' }];
    const r3 = await admin.put('/api/v1/policies').send({ policies, prune: false }).expect(200);
    expect(r3.body).toEqual({ created: [], updated: ['web-to-db'], deleted: [] });
    const list = await admin.get('/api/v1/policies').expect(200);
    expect(list.body.items.map((p: { name: string }) => p.name)).toEqual(['admins-ssh', 'lan-web', 'web-to-db']);
    await admin.put('/api/v1/policies').send({ policies: [policies[0], policies[0]], prune: false }).expect(400);
  });

  const test = (body: Record<string, unknown>) => admin.post('/api/v1/policies/test').send(body).expect(200);

  it('answers allowed/denied with matched policies and a path', async () => {
    const ok = await test({ from: { peerId: web1.peerId }, to: { peerId: db1.peerId }, protocol: 'tcp', port: 5432 });
    expect(ok.body).toMatchObject({ allowed: true, matched: [{ name: 'web-to-db' }], path: { from: { label: 'web1', address: web1.ipv4 }, gateway: { label: 'gw1' }, to: { label: 'db1:5432', address: db1.ipv4 } } });
    const denied = await test({ from: { peerId: db1.peerId }, to: { peerId: web1.peerId }, protocol: 'tcp', port: 5432 });
    expect(denied.body.allowed).toBe(false);
    expect(denied.body.reason).toMatch(/default deny/);
    const wrongPort = await test({ from: { peerId: web1.peerId }, to: { peerId: db1.peerId }, protocol: 'udp', port: 5432 });
    expect(wrongPort.body.allowed).toBe(false);
    const lan = await test({ from: { cidr: '192.168.1.50' }, to: { peerId: web1.peerId }, protocol: 'tcp', port: 443 });
    expect(lan.body).toMatchObject({ allowed: true, matched: [{ name: 'lan-web' }] });
    const user = await test({ from: { userId: adminUser }, to: { peerId: db1.peerId }, protocol: 'tcp', port: 22 });
    expect(user.body).toMatchObject({ allowed: true, matched: [{ name: 'admins-ssh' }] });
    expect(user.body.reason).toMatch(/no active device/);
    const toLan = await test({ from: { userId: adminUser }, to: { cidr: '192.168.1.20' }, protocol: 'tcp', port: 22 });
    expect(toLan.body.path.to.label).toBe('192.168.1.20/32 via router');
    await admin.post('/api/v1/policies/test').send({ from: { peerId: web1.peerId, cidr: '1.2.3.4' }, to: { peerId: db1.peerId }, protocol: 'tcp' }).expect(400);
  });

  it('a connected device of a group member gets AllowedIPs and resources', async () => {
    const tok = await deviceLogin(app, admin);
    const d = await request(app.getHttpServer()).post('/api/agent/v1/devices').set('Authorization', `Bearer ${tok.access_token}`).send({ publicKey: wgKey(), hostname: 'laptop', os: 'linux', version: '1' }).expect(201);
    const pm = await request(app.getHttpServer()).get('/api/agent/v1/netmap').set('Authorization', `Bearer ${d.body.token}`).expect(200);
    expect(pm.body.map.gateway.allowedIPs).toEqual(expect.arrayContaining([`${web1.ipv4}/32`, `${db1.ipv4}/31`, '192.168.1.0/24']));
    expect(pm.body.map.gateway.allowedIPs).not.toContain(`${d.body.ipv4}/32`);
    const res = await admin.get(`/api/v1/me/resources?peerId=${d.body.peerId}`).expect(200);
    expect(res.body.items.map((x: { name: string }) => x.name)).toEqual(expect.arrayContaining(['db1', 'web1', 'router 192.168.1.0/24']));
    const t = await test({ from: { peerId: d.body.peerId }, to: { peerId: db1.peerId }, protocol: 'tcp', port: 22 });
    expect(t.body.allowed).toBe(true);
    expect(router.ipv4).toBeDefined();
    expect(pm.body.map.internet).toBe(false);

    // internet: destinations only; the device learns it may route all traffic, AllowedIPs stay the overlay.
    const web = { name: 'admins-internet', sources: [{ type: 'group', id: adminsGroup }], destinations: [{ type: 'internet' }], services: [{ protocol: 'any' }] };
    await admin.post('/api/v1/policies').send({ ...web, name: 'bad', sources: [{ type: 'internet' }] }).expect(400);
    await admin.post('/api/v1/policies').send({ ...web, destinations: [{ type: 'internet', value: 'x' }] }).expect(400);
    await admin.post('/api/v1/policies').send(web).expect(201);
    const pm2 = await request(app.getHttpServer()).get('/api/agent/v1/netmap').set('Authorization', `Bearer ${d.body.token}`).expect(200);
    expect(pm2.body.map.internet).toBe(true);
    expect(pm2.body.map.gateway.allowedIPs).toEqual(pm.body.map.gateway.allowedIPs);
    const out = await test({ from: { peerId: d.body.peerId }, to: { cidr: '1.1.1.1' }, protocol: 'tcp', port: 443 });
    expect(out.body).toMatchObject({ allowed: true, matched: [{ name: 'admins-internet' }], path: { to: { label: '1.1.1.1/32 (internet)' } } });
  });

  it('streams SSE events (revision, audit) to admins', async () => {
    const server = app.getHttpServer() as http.Server;
    if (!server.listening) await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const cookie = (await request(server).post('/api/v1/auth/login').send({ email: 'admin@example.org', password: 'admin-password-1' }).expect(200)).headers['set-cookie'];
    const chunks: string[] = [];
    const req = http.get({ host: '127.0.0.1', port, path: '/api/v1/events', headers: { Cookie: (cookie as unknown as string[]).join('; ') } });
    const got = new Promise<void>((resolve) => {
      req.on('response', (res) => {
        expect(res.headers['content-type']).toMatch(/text\/event-stream/);
        res.on('data', (c: Buffer) => {
          chunks.push(c.toString());
          const all = chunks.join('');
          if (all.includes('event: revision') && all.includes('event: audit')) resolve();
        });
      });
    });
    await new Promise((r) => setTimeout(r, 200));
    await admin.patch(`/api/v1/peers/${web1.peerId}`).send({ tags: ['web', 'frontend'] }).expect(200);
    await got;
    req.destroy();
    const all = chunks.join('');
    expect(all).toContain(': connected');
    expect(all).toMatch(/event: peer\.updated\ndata: \{.*"tags":\["frontend","web"\]/);
  });
});
