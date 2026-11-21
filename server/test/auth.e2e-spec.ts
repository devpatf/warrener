import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { totp } from '../src/auth/totp';
import { ADMIN, Agent, createApp, loginAs, setupAdmin, web } from './helpers';

describe('auth (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('setup flow: status, create first admin, refuse second setup', async () => {
    const http = request(app.getHttpServer());
    await http.get('/api/v1/setup/status').expect(200, { needsSetup: true });
    admin = await setupAdmin(app);
    await http.get('/api/v1/setup/status').expect(200, { needsSetup: false });
    const again = await web(app).post('/api/v1/setup').send({ ...ADMIN, email: 'x@example.org' }).expect(409);
    expect(again.body).toMatchObject({ statusCode: 409, error: 'Conflict', code: 'SETUP_DONE' });
    const me = await admin.get('/api/v1/auth/me').expect(200);
    expect(me.body).toMatchObject({ user: { email: ADMIN.email, role: 'admin', status: 'active' }, csrfHeader: 'X-Warrener-Client' });
  });

  it('rejects cookie mutations without the CSRF header', async () => {
    const cookie = (await request(app.getHttpServer()).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password }).expect(200)).headers['set-cookie'];
    const r = await request(app.getHttpServer()).post('/api/v1/groups').set('Cookie', cookie).send({ name: 'x' }).expect(403);
    expect(r.body.code).toBe('CSRF');
    await request(app.getHttpServer()).post('/api/v1/groups').set('Cookie', cookie).set('X-Warrener-Client', 'web').send({ name: 'x' }).expect(201);
  });

  it('validation errors use the contract shape', async () => {
    const r = await admin.post('/api/v1/users').send({ email: 'nope', role: 'root', extra: 1 }).expect(400);
    expect(r.body.statusCode).toBe(400);
    expect(typeof r.body.message).toBe('string');
    expect(Array.isArray(r.body.details)).toBe(true);
  });

  it('login failures and logout', async () => {
    const bad = await web(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: 'wrong-password' }).expect(401);
    expect(bad.body.code).toBe('INVALID_CREDENTIALS');
    const a = await loginAs(app, ADMIN.email, ADMIN.password);
    await a.post('/api/v1/auth/logout').expect(204);
    await a.get('/api/v1/auth/me').expect(401);
  });

  it('TOTP: setup, enable, login requires code', async () => {
    const a = await loginAs(app, ADMIN.email, ADMIN.password);
    const s = await a.post('/api/v1/auth/totp/setup').expect(201);
    expect(s.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    await a.post('/api/v1/auth/totp/enable').send({ code: '000000' }).expect(400);
    await a.post('/api/v1/auth/totp/enable').send({ code: totp(s.body.secret) }).expect(200);
    const need = await web(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password }).expect(401);
    expect(need.body.code).toBe('TOTP_REQUIRED');
    const wrong = await web(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password, totp: '123456' === totp(s.body.secret) ? '654321' : '123456' }).expect(401);
    expect(wrong.body.code).toBe('TOTP_INVALID');
    const ok = await web(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password, totp: totp(s.body.secret) }).expect(200);
    expect(ok.body.user.totpEnabled).toBe(true);
    await a.post('/api/v1/auth/totp/disable').send({ code: totp(s.body.secret) }).expect(200);
  });

  it('members are restricted; admins manage users and groups', async () => {
    const u = await admin.post('/api/v1/users').send({ email: 'Member@Example.org', displayName: 'Mem', role: 'member', password: 'member-password' }).expect(201);
    expect(u.body.email).toBe('member@example.org');
    const g = await admin.post('/api/v1/groups').send({ name: 'Family' }).expect(201);
    const gm = await admin.put(`/api/v1/groups/${g.body.id}/members`).send({ userIds: [u.body.id] }).expect(200);
    expect(gm.body.memberCount).toBe(1);
    const got = await admin.get(`/api/v1/users/${u.body.id}`).expect(200);
    expect(got.body.groupIds).toEqual([g.body.id]);

    const m = await loginAs(app, 'member@example.org', 'member-password');
    await m.get('/api/v1/auth/me').expect(200);
    expect((await m.get('/api/v1/users').expect(403)).body.code).toBe('ADMIN_REQUIRED');
    await m.get('/api/v1/networks').expect(403);
    await m.get('/api/v1/networks?joinable=true').expect(200, { items: [], total: 0 });
    await m.get('/api/v1/me/devices').expect(200);

    const list = await admin.get('/api/v1/users?search=mem').expect(200);
    expect(list.body.total).toBe(1);
    await admin.patch(`/api/v1/users/${u.body.id}`).send({ status: 'disabled' }).expect(200);
    await m.get('/api/v1/auth/me').expect(401);
  });

  it('cannot demote or delete the last admin', async () => {
    const me = await admin.get('/api/v1/auth/me').expect(200);
    const r = await admin.patch(`/api/v1/users/${me.body.user.id}`).send({ role: 'member' }).expect(409);
    expect(r.body.code).toBe('LAST_ADMIN');
  });

  it('API keys: read scope can only read, token shown once', async () => {
    const k = await admin.post('/api/v1/api-keys').send({ name: 'ci', scopes: ['read'] }).expect(201);
    expect(k.body.token).toMatch(/^wrn_[A-Za-z0-9_-]{43}$/);
    const http = request(app.getHttpServer());
    await http.get('/api/v1/networks').set('Authorization', `Bearer ${k.body.token}`).expect(200);
    const w = await http.post('/api/v1/networks').set('Authorization', `Bearer ${k.body.token}`).send({ name: 'x', slug: 'x' }).expect(403);
    expect(w.body.code).toBe('INSUFFICIENT_SCOPE');
    const keys = await admin.get('/api/v1/api-keys').expect(200);
    expect(keys.body.items[0].token).toBeUndefined();
    const wk = await admin.post('/api/v1/api-keys').send({ name: 'writer', scopes: ['write'] }).expect(201);
    await http.post('/api/v1/networks').set('Authorization', `Bearer ${wk.body.token}`).send({ name: 'x', slug: 'x' }).expect(201);
    await http.get('/api/v1/users').set('Authorization', `Bearer ${wk.body.token}`).expect(403);
    await admin.delete(`/api/v1/api-keys/${k.body.id}`).expect(204);
    await http.get('/api/v1/networks').set('Authorization', `Bearer ${k.body.token}`).expect(401);
  });

  it('providers endpoint and audit log', async () => {
    const p = await request(app.getHttpServer()).get('/api/v1/auth/providers').expect(200);
    expect(p.body).toEqual({ localLogin: true, providers: [] });
    await admin.post('/api/v1/oidc-providers').send({ name: 'Keycloak', slug: 'kc', issuer: 'https://id.example.org/realms/x', clientId: 'warrener', clientSecret: 's3cret', groupsClaim: 'groups' }).expect(201);
    const list = await admin.get('/api/v1/oidc-providers').expect(200);
    expect(list.body.items[0]).toMatchObject({ slug: 'kc', hasClientSecret: true });
    expect(JSON.stringify(list.body)).not.toContain('s3cret');
    const audit = await admin.get('/api/v1/audit?action=auth.login').expect(200);
    expect(audit.body.total).toBeGreaterThan(0);
    const failed = await admin.get('/api/v1/audit?action=auth.login_failed').expect(200);
    expect(failed.body.items[0].details.reason).toBeDefined();
  });

  it('health is public', async () => {
    const r = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(r.body.status).toBe('ok');
  });
});
