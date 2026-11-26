import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Agent, createApp, createNetwork, enrollGateway, setupAdmin, wgKey } from './helpers';

type Rpc = { jsonrpc: '2.0'; id: number | string | null; result?: Record<string, unknown>; error?: { code: number; message: string } };
type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

describe('MCP endpoint (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;
  let net: { id: string };
  let readKey: string;
  let writeKey: string;
  let adminKey: string;
  let seq = 0;

  const rpc = (token: string, method: string, params?: unknown) =>
    request(app.getHttpServer())
      .post('/api/v1/mcp')
      .set('Authorization', `Bearer ${token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: ++seq, method, ...(params !== undefined ? { params } : {}) });
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args }).expect(200);
    const res = (r.body as Rpc).result as unknown as ToolResult;
    return { ...res, json: res.isError ? undefined : (JSON.parse(res.content[0].text) as Record<string, unknown>) };
  };
  const toolNames = async (token: string) =>
    (((await rpc(token, 'tools/list').expect(200)).body as Rpc).result!.tools as { name: string }[]).map((t) => t.name);

  beforeAll(async () => {
    app = await createApp();
    admin = await setupAdmin(app);
    net = await createNetwork(admin, 'home');
    const key = async (scopes: string[]) => (await admin.post('/api/v1/api-keys').send({ name: scopes.join('-'), scopes }).expect(201)).body.token as string;
    readKey = await key(['read']);
    writeKey = await key(['read', 'write']);
    adminKey = await key(['admin']);
  });
  afterAll(async () => {
    await app.close();
  });

  it('needs authentication and an admin', async () => {
    await request(app.getHttpServer()).post('/api/v1/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' }).expect(401);
    await admin.post('/api/v1/users').send({ email: 'm@example.org', displayName: 'M', role: 'member', password: 'member-password-1' }).expect(201);
    const m = request.agent(app.getHttpServer()).set('X-Warrener-Client', 'web');
    await m.post('/api/v1/auth/login').send({ email: 'm@example.org', password: 'member-password-1' }).expect(200);
    await m.post('/api/v1/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' }).expect(403);
  });

  it('initializes, answers pings and acknowledges notifications', async () => {
    const init = await rpc(readKey, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }).expect(200);
    expect(init.headers['content-type']).toMatch(/application\/json/);
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'warrener' } });
    const unknown = await rpc(readKey, 'initialize', { protocolVersion: '1999-01-01' }).expect(200);
    expect(unknown.body.result.protocolVersion).toBe('2025-11-25');
    expect((await rpc(readKey, 'ping').expect(200)).body).toEqual({ jsonrpc: '2.0', id: seq, result: {} });
    await request(app.getHttpServer())
      .post('/api/v1/mcp')
      .set('Authorization', `Bearer ${readKey}`)
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      .expect(202);
    expect((await rpc(readKey, 'nope').expect(200)).body.error.code).toBe(-32601);
    await request(app.getHttpServer()).get('/api/v1/mcp').set('Authorization', `Bearer ${readKey}`).expect(405);
    await request(app.getHttpServer()).post('/api/v1/mcp').set('Authorization', `Bearer ${readKey}`).set('Origin', 'https://evil.example').send({ jsonrpc: '2.0', id: 1, method: 'ping' }).expect(403);
  });

  it('lists only the tools the API key may use', async () => {
    const read = await toolNames(readKey);
    expect(read).toContain('list_networks');
    expect(read).not.toContain('create_network');
    expect(read).not.toContain('list_users');
    const write = await toolNames(writeKey);
    expect(write).toEqual(expect.arrayContaining(['create_network', 'create_policy', 'set_route_status']));
    expect(write).not.toContain('create_user');
    const all = await toolNames(adminKey);
    expect(all).toEqual(expect.arrayContaining(['create_network', 'list_users', 'create_user']));
    const tools = ((await rpc(adminKey, 'tools/list').expect(200)).body as Rpc).result!.tools as { name: string; inputSchema: { type: string }; annotations: Record<string, boolean> }[];
    for (const t of tools) expect(t.inputSchema.type).toBe('object');
    expect(tools.find((t) => t.name === 'delete_network')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find((t) => t.name === 'list_users')!.annotations.readOnlyHint).toBe(true);
  });

  it('runs read tools', async () => {
    const r = await call(readKey, 'list_networks');
    expect(r.isError).toBeFalsy();
    expect((r.json!.items as { id: string }[]).map((n) => n.id)).toContain(net.id);
    const g = await call(readKey, 'get_network', { id: net.id });
    expect(g.json).toMatchObject({ network: { id: net.id }, segments: expect.any(Array), dnsRecords: [] });
    const o = await call(readKey, 'get_overview');
    expect(o.json!.counts).toBeDefined();
  });

  it('enforces API key scopes per tool, like REST', async () => {
    const denied = await call(readKey, 'create_network', { name: 'Lab', slug: 'lab' });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toMatch(/'write' scope/);
    const users = await call(writeKey, 'list_users');
    expect(users.isError).toBe(true);
    expect((await call(adminKey, 'list_users')).json!.total).toBe(2);
  });

  it('runs write tools with validation and audit', async () => {
    const bad = await call(writeKey, 'create_network', { name: 'Lab', slug: 'Not A Slug' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/slug/);
    const extra = await call(writeKey, 'create_network', { name: 'Lab', slug: 'lab', bogus: 1 });
    expect(extra.isError).toBe(true);
    const created = await call(writeKey, 'create_network', { name: 'Lab', slug: 'lab' });
    expect(created.isError).toBeFalsy();
    const labId = created.json!.id as string;
    const dns = await call(writeKey, 'create_dns_record', { networkId: labId, name: 'nas', type: 'A', value: '192.168.1.20' });
    expect(dns.json).toMatchObject({ name: 'nas', type: 'A' });
    expect((await call(writeKey, 'create_network', { name: 'Lab 2', slug: 'lab' })).isError).toBe(true);
    const badId = await call(writeKey, 'delete_network', { id: 'x' });
    expect(badId.content[0].text).toMatch(/UUID/);
    await call(writeKey, 'delete_dns_record', { id: dns.json!.id });
    expect((await call(writeKey, 'delete_network', { id: labId })).json).toEqual({ ok: true });
    const audit = await admin.get('/api/v1/audit?action=network.*').expect(200);
    const ev = (audit.body.items as { action: string; actorType: string; actorName?: string }[]).find((e) => e.action === 'network.delete')!;
    expect(ev).toMatchObject({ actorType: 'api_key', actorName: expect.stringContaining('read-write') });
  });

  it('creates config peers with a wg-quick template, rotates keys and sets subnets', async () => {
    await enrollGateway(app, admin);
    const pk = wgKey();
    const r = await call(writeKey, 'create_wireguard_peer', { kind: 'machine', name: 'mcp-nas', publicKey: pk, networkId: net.id, advertiseRoutes: [{ cidr: '192.168.77.0/24' }] });
    expect(r.isError).toBeFalsy();
    const out = r.json as { peer: { id: string; publicKey: string; provisioning: string }; fileName: string; config: string };
    expect(out.peer).toMatchObject({ publicKey: pk, provisioning: 'config' });
    expect(out.fileName).toBe('wrn-home');
    expect(out.config).toContain('PrivateKey = <PRIVATE KEY>');
    expect(out.config).toContain('Endpoint = gw.example.org:51820');
    expect(out.config).toContain('PostUp = sysctl -q -w net.ipv4.ip_forward=1');
    const pk2 = wgKey();
    const rot = await call(writeKey, 'rotate_wireguard_key', { id: out.peer.id, publicKey: pk2, expiresAt: null });
    expect((rot.json as { peer: { publicKey: string } }).peer.publicKey).toBe(pk2);
    const routes = await call(writeKey, 'set_peer_routes', { id: out.peer.id, advertise: [{ cidr: '192.168.78.0/24', mode: 'routed' }] });
    expect((routes.json as { routes: { cidr: string; status: string }[] }).routes).toEqual([expect.objectContaining({ cidr: '192.168.78.0/24', status: 'approved', mode: 'routed' })]);
    expect(await toolNames(readKey)).not.toContain('create_wireguard_peer');
    const bad = await call(writeKey, 'create_wireguard_peer', { kind: 'machine', name: 'x', publicKey: 'nope', networkId: net.id });
    expect(bad.isError).toBe(true);
  });

  it('rejects malformed messages and unknown tools', async () => {
    const http = request(app.getHttpServer()).post('/api/v1/mcp').set('Authorization', `Bearer ${readKey}`);
    expect((await http.send({ id: 1, method: 'ping' }).expect(200)).body.error.code).toBe(-32600);
    expect((await rpc(readKey, 'tools/call', { name: 'nope' }).expect(200)).body.error.code).toBe(-32602);
    const batch = await request(app.getHttpServer())
      .post('/api/v1/mcp')
      .set('Authorization', `Bearer ${readKey}`)
      .send([{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }])
      .expect(200);
    expect(batch.body).toEqual([{ jsonrpc: '2.0', id: 'a', result: {} }]);
  });
});
