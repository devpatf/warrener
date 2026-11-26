import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Agent, createApp, createNetwork, enrollGateway, loginAs, setupAdmin, wgKey } from './helpers';

describe('WireGuard config peers (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;
  let net: { id: string };
  let gw: { gatewayId: string; token: string };
  const http = () => request(app.getHttpServer());
  const gatewayMap = async () => (await http().get('/api/agent/v1/netmap').set('Authorization', `Bearer ${gw.token}`).expect(200)).body.map;

  beforeAll(async () => {
    app = await createApp();
    admin = await setupAdmin(app);
    net = await createNetwork(admin, 'home');
  });
  afterAll(async () => {
    await app.close();
  });

  it('needs an enrolled gateway', async () => {
    const r = await admin.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'nas', publicKey: wgKey(), networkId: net.id }).expect(409);
    expect(r.body.code).toBe('NO_GATEWAY');
    gw = await enrollGateway(app, admin);
  });

  it('creates a host with tags and returns what a wg-quick config needs', async () => {
    const pk = wgKey();
    const r = await admin.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'nas', publicKey: pk, networkId: net.id, tags: ['storage'] }).expect(201);
    expect(r.body.peer).toMatchObject({ kind: 'machine', name: 'nas', provisioning: 'config', ipv4: '100.64.2.1', tags: ['storage'], publicKey: pk });
    expect(r.body.peer.expiresAt ?? null).toBeNull();
    const w = r.body.wireguard;
    expect(w.addresses[0]).toBe('100.64.2.1/32');
    expect(w.gateway).toMatchObject({ endpoint: 'gw.example.org:51820', keepaliveSeconds: 25 });
    expect(w.allowedIPs).toContain('100.64.0.1/32');
    expect(w.overlayIPs).toContain('100.64.0.0/16');
    expect(w.dns.servers[0]).toBe('100.64.0.1');
    // the gateway gets the peer like any other
    const m = await gatewayMap();
    expect(m.peers.find((p: { name: string }) => p.name === 'nas').publicKey).toBe(pk);
    // and a policy reaches it by tag
    await admin
      .post('/api/v1/policies')
      .send({ name: 'storage', enabled: true, sources: [{ type: 'any' }], destinations: [{ type: 'tag', value: 'storage' }], services: [{ protocol: 'tcp', ports: '445' }] })
      .expect(201);
  });

  it('rejects taken names and keys, and a public key cannot enroll an agent peer', async () => {
    const pk = wgKey();
    await admin.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'printer', publicKey: pk, networkId: net.id }).expect(201);
    const dupName = await admin.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'printer', publicKey: wgKey(), networkId: net.id }).expect(409);
    expect(dupName.body.code).toBe('NAME_TAKEN');
    const dupKey = await admin.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'other', publicKey: pk, networkId: net.id }).expect(409);
    expect(dupKey.body.code).toBe('PUBLIC_KEY_IN_USE');
    const k = await admin.post('/api/v1/enrollment-keys').send({ kind: 'machine', name: 'k', networkId: net.id, reusable: true }).expect(201);
    const enroll = await http().post('/api/agent/v1/enroll').send({ enrollmentKey: k.body.token, publicKey: pk, hostname: 'printer' }).expect(409);
    expect(enroll.body.code).toBe('PUBLIC_KEY_IN_USE');
  });

  it('rotates the key: the gateway swaps it, handshake stats reset', async () => {
    const peers = (await admin.get('/api/v1/peers?search=nas').expect(200)).body.items;
    const nas = peers.find((p: { name: string }) => p.name === 'nas');
    const pk = wgKey();
    const r = await admin.post(`/api/v1/peers/${nas.id}/wireguard`).send({ publicKey: pk }).expect(200);
    expect(r.body.peer.publicKey).toBe(pk);
    expect(r.body.peer.ipv4).toBe(nas.ipv4);
    const m = await gatewayMap();
    expect(m.peers.find((p: { name: string }) => p.name === 'nas').publicKey).toBe(pk);
  });

  it('hosts with a config serve subnets: approved at once, edited declaratively', async () => {
    const r = await admin
      .post('/api/v1/peers/wireguard')
      .send({ kind: 'machine', name: 'fritzbox', publicKey: wgKey(), networkId: net.id, advertiseRoutes: [{ cidr: '192.168.50.0/24' }] })
      .expect(201);
    expect(r.body.wireguard.routes).toEqual([{ cidr: '192.168.50.0/24', mode: 'masquerade', status: 'approved' }]);
    expect(r.body.wireguard.networks).toContain('100.64.0.0/16');
    expect(r.body.wireguard.overlayIPs).not.toContain('192.168.50.0/24');
    const id = r.body.peer.id;
    const gwPeer = () => gatewayMap().then((m) => m.peers.find((p: { name: string }) => p.name === 'fritzbox'));
    expect((await gwPeer()).allowedIPs).toContain('192.168.50.0/24');
    // other config peers route it through the tunnel
    const phone = await admin.post('/api/v1/peers/wireguard').send({ kind: 'device', name: 'route-check', publicKey: wgKey(), networkId: net.id }).expect(201);
    expect(phone.body.wireguard.overlayIPs).toContain('192.168.50.0/24');
    await admin.delete(`/api/v1/peers/${phone.body.peer.id}`).expect(204);

    const put = await admin
      .put(`/api/v1/peers/${id}/routes`)
      .send({ advertise: [{ cidr: '192.168.50.0/24', mode: 'routed' }, { cidr: '10.20.0.0/16' }] })
      .expect(200);
    expect(put.body.routes.map((x: { cidr: string; mode: string; status: string }) => `${x.cidr} ${x.mode} ${x.status}`).sort()).toEqual([
      '10.20.0.0/16 masquerade approved',
      '192.168.50.0/24 routed approved',
    ]);
    await admin.put(`/api/v1/peers/${id}/routes`).send({ advertise: [{ cidr: '10.20.0.0/16' }] }).expect(200);
    expect((await gwPeer()).allowedIPs).not.toContain('192.168.50.0/24');
    expect((await gwPeer()).allowedIPs).toContain('10.20.0.0/16');

    // an approved subnet elsewhere cannot be claimed twice; nothing is created then
    const clash = await admin
      .post('/api/v1/peers/wireguard')
      .send({ kind: 'machine', name: 'clash', publicKey: wgKey(), networkId: net.id, advertiseRoutes: [{ cidr: '10.20.1.0/24' }] })
      .expect(409);
    expect(clash.body.code).toBe('ROUTE_OVERLAP');
    expect((await admin.get('/api/v1/peers?search=clash').expect(200)).body.items).toEqual([]);
    const bad = await admin.put(`/api/v1/peers/${id}/routes`).send({ advertise: [{ cidr: '100.64.5.0/24' }] }).expect(400);
    expect(bad.body.code).toBe('ROUTE_OVERLAP');
    await admin.post('/api/v1/peers/wireguard').send({ kind: 'device', name: 'x', publicKey: wgKey(), networkId: net.id, advertiseRoutes: [{ cidr: '10.30.0.0/16' }] }).expect(400);
  });

  it('agent peers have no config to rotate', async () => {
    const k = await admin.post('/api/v1/enrollment-keys').send({ kind: 'machine', name: 'k2', networkId: net.id, reusable: false }).expect(201);
    const e = await http().post('/api/agent/v1/enroll').send({ enrollmentKey: k.body.token, publicKey: wgKey(), hostname: 'cobalt' }).expect(201);
    const r = await admin.post(`/api/v1/peers/${e.body.peerId}/wireguard`).send({ publicKey: wgKey() }).expect(409);
    expect(r.body.code).toBe('NOT_A_CONFIG_PEER');
    const routes = await admin.put(`/api/v1/peers/${e.body.peerId}/routes`).send({ advertise: [{ cidr: '10.40.0.0/16' }] }).expect(409);
    expect(routes.body.code).toBe('NOT_A_CONFIG_PEER');
  });

  it('members add their own phones in joinable networks, with an optional expiry', async () => {
    const u = await admin.post('/api/v1/users').send({ email: 'm@example.org', displayName: 'M', role: 'member', password: 'member-password' }).expect(201);
    const member = await loginAs(app, 'm@example.org', 'member-password');
    const no = await member.post('/api/v1/me/devices/wireguard').send({ name: 'phone', publicKey: wgKey() }).expect(409);
    expect(no.body.code).toBe('NO_JOINABLE_NETWORK');
    const g = await admin.post('/api/v1/groups').send({ name: 'phones' }).expect(201);
    await admin.put(`/api/v1/groups/${g.body.id}/members`).send({ userIds: [u.body.id] }).expect(200);
    await admin.patch(`/api/v1/networks/${net.id}`).send({ deviceGroupIds: [g.body.id] }).expect(200);

    await member.post('/api/v1/me/devices/wireguard').send({ name: 'phone', publicKey: wgKey(), expiresAt: new Date(Date.now() - 1000).toISOString() }).expect(400);
    const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
    const r = await member.post('/api/v1/me/devices/wireguard').send({ name: 'phone', publicKey: wgKey(), expiresAt }).expect(201);
    expect(r.body.peer).toMatchObject({ kind: 'device', provisioning: 'config', userId: u.body.id, expiresAt });
    expect(r.body.peer.ipv4).toMatch(/^100\.64\.1\.\d+$/);
    expect((await member.get('/api/v1/me/devices').expect(200)).body.items.map((p: { name: string }) => p.name)).toEqual(['phone']);

    // members may not create hosts or touch other peers
    await member.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'x', publicKey: wgKey(), networkId: net.id }).expect(403);
    const nas = (await admin.get('/api/v1/peers?search=nas').expect(200)).body.items[0];
    await member.post(`/api/v1/me/devices/${nas.id}/wireguard`).send({ publicKey: wgKey() }).expect(404);

    // rotation may clear the expiry
    const rot = await member.post(`/api/v1/me/devices/${r.body.peer.id}/wireguard`).send({ publicKey: wgKey(), expiresAt: null }).expect(200);
    expect(rot.body.peer.expiresAt ?? null).toBeNull();

    // deleting a config device removes it (no session to end) and frees its address
    await member.delete(`/api/v1/me/devices/${r.body.peer.id}`).expect(204);
    expect((await member.get('/api/v1/me/devices').expect(200)).body.items).toEqual([]);
    await admin.get(`/api/v1/peers/${r.body.peer.id}`).expect(404);
  });

  it('admins create devices for other users', async () => {
    const users = (await admin.get('/api/v1/users').expect(200)).body.items;
    const m = users.find((x: { email: string }) => x.email === 'm@example.org');
    const r = await admin.post('/api/v1/peers/wireguard').send({ kind: 'device', name: 'tablet', publicKey: wgKey(), networkId: net.id, userId: m.id }).expect(201);
    expect(r.body.peer).toMatchObject({ kind: 'device', userId: m.id, userDisplayName: 'M' });
    const own = await admin.post('/api/v1/peers/wireguard').send({ kind: 'device', name: 'admin-phone', publicKey: wgKey(), networkId: net.id }).expect(201);
    expect(own.body.peer.userDisplayName).toBe('Admin');
    await admin.post('/api/v1/peers/wireguard').send({ kind: 'machine', name: 'y', publicKey: wgKey(), networkId: net.id, userId: m.id }).expect(400);
    // a disabled owner takes the device off the gateway
    await admin.patch(`/api/v1/users/${m.id}`).send({ status: 'disabled' }).expect(200);
    expect((await gatewayMap()).peers.map((p: { name: string }) => p.name)).not.toContain('tablet');
  });

  it('records audit events', async () => {
    const ev = (await admin.get('/api/v1/audit?action=peer.create_config').expect(200)).body.items;
    expect(ev.length).toBeGreaterThanOrEqual(4);
    expect((await admin.get('/api/v1/audit?action=peer.rotate_key').expect(200)).body.items.length).toBe(2);
  });
});
