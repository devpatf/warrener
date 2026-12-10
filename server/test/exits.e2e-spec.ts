import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Agent, createApp, createNetwork, deviceLogin, enrollGateway, enrollMachine, setupAdmin, wgKey } from './helpers';

describe('exit nodes and exit profiles (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;
  let net: { id: string };
  let gw: { gatewayId: string; token: string };
  let exitM: { peerId: string; token: string; ipv4: string };
  let plain: { peerId: string; token: string; ipv4: string };
  let exitId: string;
  let profileId: string;
  let device: { peerId: string; token: string; ipv4: string };

  const agent = (token: string) => ({
    get: (url: string) => request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token}`),
    put: (url: string) => request(app.getHttpServer()).put(url).set('Authorization', `Bearer ${token}`),
    post: (url: string) => request(app.getHttpServer()).post(url).set('Authorization', `Bearer ${token}`),
  });
  const netmap = async (token: string) => (await agent(token).get('/api/agent/v1/netmap').expect(200)).body.map;

  beforeAll(async () => {
    app = await createApp();
    admin = await setupAdmin(app);
    net = await createNetwork(admin, 'home');
    gw = await enrollGateway(app, admin);
    const k = (await admin.post('/api/v1/enrollment-keys').send({ kind: 'machine', name: 'k', networkId: net.id, reusable: true }).expect(201)).body.token;
    exitM = await enrollMachine(app, k, 'cobalt', { advertiseExit: true, exitEgress: 'vpn' });
    plain = await enrollMachine(app, k, 'hydra');
    const tok = await deviceLogin(app, admin);
    device = (
      await request(app.getHttpServer())
        .post('/api/agent/v1/devices')
        .set('Authorization', `Bearer ${tok.access_token}`)
        .send({ publicKey: wgKey(), hostname: 'laptop', os: 'linux', version: '1' })
        .expect(201)
    ).body;
  });
  afterAll(async () => {
    await app.close();
  });

  it('enrolling with advertiseExit creates a pending exit node; the map says pending', async () => {
    const list = await admin.get('/api/v1/exit-nodes').expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ peerId: exitM.peerId, peerName: 'cobalt', status: 'pending', slot: 0, egress: 'vpn', profileCount: 0 });
    exitId = list.body.items[0].id;
    expect((await netmap(exitM.token)).exit).toEqual({ status: 'pending' });
    expect((await netmap(plain.token)).exit).toBeUndefined();
  });

  it('PUT /exit advertises, updates egress and withdraws; devices are refused', async () => {
    const r = await agent(plain.token).put('/api/agent/v1/exit').send({ advertise: true }).expect(200);
    expect(r.body.exit).toMatchObject({ peerName: 'hydra', status: 'pending', slot: 1 });
    await agent(plain.token).put('/api/agent/v1/exit').send({ advertise: true, egress: 'bad name!' }).expect(400);
    await agent(plain.token).put('/api/agent/v1/exit').send({ advertise: false }).expect(200);
    expect((await admin.get('/api/v1/exit-nodes').expect(200)).body.items).toHaveLength(1);
    const d = await agent(device.token).put('/api/agent/v1/exit').send({ advertise: true }).expect(403);
    expect(d.body.code).toBe('NOT_A_MACHINE');
  });

  it('approving gives the exit node its GRE parameters and the gateway a node', async () => {
    const a = await admin.post(`/api/v1/exit-nodes/${exitId}/approve`).expect(200);
    expect(a.body.status).toBe('approved');
    const m = await netmap(exitM.token);
    expect(m.exit).toMatchObject({ status: 'approved', remote: '100.64.0.1', mtu: 1356, local4: '169.254.83.2', peer4: '169.254.83.1' });
    const g = await netmap(gw.token);
    expect(g.exits.nodes).toEqual([expect.objectContaining({ id: exitId, name: 'cobalt', slot: 0, remote: exitM.ipv4, local4: '169.254.83.1' })]);
    expect(g.exits.profiles).toEqual([]);
  });

  it('validates profiles and policy references', async () => {
    const bad = await admin.post('/api/v1/exit-profiles').send({ name: 'x', rules: [{ services: [{ protocol: 'any' }], exitId: '00000000-0000-4000-8000-000000000000' }] }).expect(400);
    expect(bad.body.code).toBe('UNKNOWN_EXIT_NODE');
    await admin.post('/api/v1/exit-profiles').send({ name: 'x', rules: [] }).expect(400);
    await admin.post('/api/v1/exit-profiles').send({ name: 'x', rules: [{ services: [{ protocol: 'tcp', ports: '0' }], exitId: null }] }).expect(400);
    const pol = await admin
      .post('/api/v1/policies')
      .send({ name: 'p', sources: [{ type: 'any' }], destinations: [{ type: 'internet', via: '00000000-0000-4000-8000-000000000000' }], services: [{ protocol: 'any' }] })
      .expect(400);
    expect(pol.body.code).toBe('UNKNOWN_EXIT_NODE');
  });

  it('a profile is offered once a policy allows its exit node; selecting it steers the peer', async () => {
    const p = await admin
      .post('/api/v1/exit-profiles')
      .send({
        name: 'web-via-cobalt',
        description: 'Web through cobalt',
        rules: [
          { services: [{ protocol: 'tcp', ports: '80,443' }, { protocol: 'udp', ports: '443' }], exitId },
          { services: [{ protocol: 'any' }], exitId: null },
        ],
        dnsExitId: exitId,
      })
      .expect(201);
    profileId = p.body.id;
    expect(p.body).toMatchObject({ name: 'web-via-cobalt', dnsExitId: exitId, selectedBy: 0 });
    expect((await admin.post('/api/v1/exit-profiles').send({ name: 'web-via-cobalt', rules: [{ services: [{ protocol: 'any' }], exitId: null }] }).expect(409)).body.code).toBe('NAME_TAKEN');
    expect((await admin.get('/api/v1/exit-nodes').expect(200)).body.items[0].profileCount).toBe(1);

    // Not allowed yet.
    expect((await netmap(device.token)).exitProfiles).toBeUndefined();
    const no = await agent(device.token).put('/api/agent/v1/exit-profile').send({ profileId }).expect(403);
    expect(no.body.code).toBe('EXIT_PROFILE_NOT_ALLOWED');

    await admin
      .post('/api/v1/policies')
      .send({ name: 'via-cobalt', sources: [{ type: 'peer', id: device.peerId }], destinations: [{ type: 'internet', via: exitId }], services: [{ protocol: 'any' }] })
      .expect(201);
    const pm = await netmap(device.token);
    expect(pm.exitProfiles).toEqual([{ id: profileId, name: 'web-via-cobalt', description: 'Web through cobalt' }]);
    expect(pm.exitProfile).toBeUndefined();
    expect(pm.internet).toBe(false);

    await agent(device.token).put('/api/agent/v1/exit-profile').send({ profileId }).expect(204);
    expect((await netmap(device.token)).exitProfile).toBe(profileId);
    const g = await netmap(gw.token);
    expect(g.exits.profiles).toEqual([expect.objectContaining({ id: profileId, src4: [`${device.ipv4}/32`] })]);
    expect(g.dns.steer).toEqual([expect.objectContaining({ src4: [`${device.ipv4}/32`], upstream: ['169.254.83.2', 'fdc8:1f7e:2bd4:83::2'] })]);
    expect(g.firewall.rules.find((r: { exit?: string }) => r.exit === exitId)).toMatchObject({ name: 'via-cobalt' });
    expect((await admin.get('/api/v1/exit-profiles').expect(200)).body.items[0].selectedBy).toBe(1);
    await agent(device.token).put('/api/agent/v1/exit-profile').send({ profileId: '00000000-0000-4000-8000-000000000000' }).expect(404);
  });

  it('egress status is stored from /status', async () => {
    await agent(exitM.token).post('/api/agent/v1/status').send({ version: '1', uptimeSeconds: 1, exit: { egressUp: true } }).expect(204);
    expect((await admin.get('/api/v1/exit-nodes').expect(200)).body.items[0].egressUp).toBe(true);
  });

  it('disabling the exit node stops the steering; null deselects', async () => {
    await admin.post(`/api/v1/exit-nodes/${exitId}/disable`).expect(200);
    expect((await netmap(device.token)).exitProfile).toBeUndefined();
    expect((await netmap(exitM.token)).exit).toEqual({ status: 'disabled' });
    expect((await netmap(gw.token)).exits).toBeUndefined();
    await admin.post(`/api/v1/exit-nodes/${exitId}/approve`).expect(200);
    expect((await netmap(device.token)).exitProfile).toBe(profileId);
    await agent(device.token).put('/api/agent/v1/exit-profile').send({ profileId: null }).expect(204);
    expect((await netmap(device.token)).exitProfile).toBeUndefined();
    const audit = await admin.get('/api/v1/audit').expect(200);
    const actions = audit.body.items.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['exit.advertise', 'exit.approve', 'exit.disable', 'exit_profile.create', 'peer.exit_profile']));
  });

  it('profiles can be edited and deleted', async () => {
    const u = await admin.patch(`/api/v1/exit-profiles/${profileId}`).send({ description: '', dnsExitId: null }).expect(200);
    expect(u.body.description).toBeUndefined();
    expect(u.body.dnsExitId).toBeUndefined();
    await admin.delete(`/api/v1/exit-profiles/${profileId}`).expect(204);
    expect((await admin.get('/api/v1/exit-profiles').expect(200)).body.items).toEqual([]);
  });
});
