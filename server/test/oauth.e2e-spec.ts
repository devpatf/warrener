import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Agent, createApp, deviceLogin, pkce, setupAdmin } from './helpers';

describe('OAuth authorization server (e2e)', () => {
  let app: INestApplication;
  let admin: Agent;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createApp();
    admin = await setupAdmin(app);
  });
  afterAll(async () => {
    await app.close();
  });

  it('publishes RFC 8414 metadata', async () => {
    const r = await http().get('/.well-known/oauth-authorization-server').expect(200);
    expect(r.body).toMatchObject({
      issuer: 'http://localhost:3300',
      token_endpoint: 'http://localhost:3300/oauth/token',
      device_authorization_endpoint: 'http://localhost:3300/oauth/device/code',
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
    });
  });

  describe('authorization code + PKCE', () => {
    const { verifier, challenge } = pkce();
    const redirect = 'http://127.0.0.1:53682/callback';
    const q = (extra: Record<string, string> = {}) =>
      new URLSearchParams({ response_type: 'code', client_id: 'wrn-cli', redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'openid offline_access warrener', ...extra }).toString();
    let code = '';
    let refresh = '';

    it('rejects unknown clients and non-loopback redirects with JSON (no redirect)', async () => {
      await http().get(`/oauth/authorize?${q({ client_id: 'evil' })}`).expect(400);
      const r = await http().get(`/oauth/authorize?${q({ redirect_uri: 'https://evil.example/callback' })}`).expect(400);
      expect(r.body.code).toBe('INVALID_REDIRECT_URI');
    });

    it('redirects protocol errors to the client', async () => {
      const r = await admin.get(`/oauth/authorize?${q({ code_challenge_method: 'plain' })}`).expect(302);
      expect(r.headers.location).toMatch(/^http:\/\/127\.0\.0\.1:53682\/callback\?error=invalid_request/);
      expect(r.headers.location).toContain('state=xyz');
    });

    it('sends users without a session to the login page', async () => {
      const r = await http().get(`/oauth/authorize?${q()}`).expect(302);
      expect(r.headers.location).toMatch(/^\/#\/login\?returnTo=%2Foauth%2Fauthorize/);
    });

    it('consent → code → tokens', async () => {
      const r = await admin.get(`/oauth/authorize?${q()}`).expect(302);
      const m = /^\/#\/oauth\/consent\?request=([0-9a-f-]{36})$/.exec(r.headers.location);
      expect(m).not.toBeNull();
      const info = await admin.get(`/api/v1/oauth/consent/${m![1]}`).expect(200);
      expect(info.body).toMatchObject({ clientId: 'wrn-cli', clientName: 'wrn CLI', redirectUri: redirect });
      const c = await admin.post(`/api/v1/oauth/consent/${m![1]}`).send({ approve: true, hostname: 'laptop' }).expect(200);
      const u = new URL(c.body.redirectTo);
      expect(u.origin + u.pathname).toBe(redirect);
      expect(u.searchParams.get('state')).toBe('xyz');
      code = u.searchParams.get('code')!;
      expect(code).toBeTruthy();
      // the request is single-use
      await admin.post(`/api/v1/oauth/consent/${m![1]}`).send({ approve: true }).expect(404);
    });

    it('rejects a wrong verifier and code reuse', async () => {
      const bad = await http().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'wrn-cli', code_verifier: pkce().verifier }).expect(400);
      expect(bad.body.error).toBe('invalid_grant');
      // the failed attempt consumed the code (one shot)
      const again = await http().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'wrn-cli', code_verifier: verifier }).expect(400);
      expect(again.body.error).toBe('invalid_grant');
    });

    it('exchanges a fresh code; the access token works as bearer', async () => {
      const r = await admin.get(`/oauth/authorize?${q()}`).expect(302);
      const id = r.headers.location.split('request=')[1];
      const c = await admin.post(`/api/v1/oauth/consent/${id}`).send({ approve: true }).expect(200);
      const code2 = new URL(c.body.redirectTo).searchParams.get('code')!;
      // a different loopback port must not be accepted at the token endpoint (exact match there)
      await http().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code: code2, redirect_uri: 'http://127.0.0.1:1/callback', client_id: 'wrn-cli', code_verifier: verifier }).expect(400);
      const r2 = await admin.get(`/oauth/authorize?${q()}`).expect(302);
      const c2 = await admin.post(`/api/v1/oauth/consent/${r2.headers.location.split('request=')[1]}`).send({ approve: true }).expect(200);
      const code3 = new URL(c2.body.redirectTo).searchParams.get('code')!;
      const t = await http().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code: code3, redirect_uri: redirect, client_id: 'wrn-cli', code_verifier: verifier }).expect(200);
      expect(t.body).toMatchObject({ token_type: 'Bearer', expires_in: 900, scope: 'openid offline_access warrener' });
      expect(t.headers['cache-control']).toBe('no-store');
      const [, payload] = t.body.access_token.split('.');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      expect(claims).toMatchObject({ cid: 'wrn-cli', iss: 'http://localhost:3300', scope: 'openid offline_access warrener' });
      await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${t.body.access_token}`).expect(200);
      refresh = t.body.refresh_token;
    });

    it('rotates refresh tokens and revokes the family on reuse', async () => {
      const r1 = await http().post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'wrn-cli' }).expect(200);
      expect(r1.body.refresh_token).not.toBe(refresh);
      const r2 = await http().post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: 'wrn-cli' }).expect(200);
      // reuse of the first (rotated) token
      const reuse = await http().post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'wrn-cli' }).expect(400);
      expect(reuse.body.error).toBe('invalid_grant');
      // whole family is gone, including the newest token
      await http().post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: r2.body.refresh_token, client_id: 'wrn-cli' }).expect(400);
    });

    it('revocation of a refresh token always returns 200 and kills the family', async () => {
      const t = await deviceLogin(app, admin);
      await http().post('/oauth/revoke').type('form').send({ token: t.refresh_token, client_id: 'wrn-cli' }).expect(200);
      await http().post('/oauth/revoke').type('form').send({ token: 'garbage' }).expect(200);
      await http().post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: 'wrn-cli' }).expect(400);
    });
  });

  describe('Warrener for Android (custom URI scheme redirect)', () => {
    const { verifier, challenge } = pkce();
    const redirect = 'io.github.devpatf.warrener:/oauth/callback';
    const q = (extra: Record<string, string> = {}) =>
      new URLSearchParams({ response_type: 'code', client_id: 'warrener-android', redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st', hostname: 'Pixel-8', ...extra }).toString();

    it('accepts only its own redirect URI', async () => {
      const r = await admin.get(`/oauth/authorize?${q({ redirect_uri: 'http://127.0.0.1:1/callback' })}`).expect(400);
      expect(r.body.code).toBe('INVALID_REDIRECT_URI');
      await admin.get(`/oauth/authorize?${q({ client_id: 'warrener-desktop' })}`).expect(400);
    });

    it('consent → app redirect → tokens', async () => {
      const r = await admin.get(`/oauth/authorize?${q()}`).expect(302);
      const id = r.headers.location.split('request=')[1];
      const info = await admin.get(`/api/v1/oauth/consent/${id}`).expect(200);
      expect(info.body).toMatchObject({ clientId: 'warrener-android', clientName: 'Warrener for Android', hostname: 'Pixel-8' });
      const c = await admin.post(`/api/v1/oauth/consent/${id}`).send({ approve: true }).expect(200);
      expect(c.body.redirectTo).toMatch(/^io\.github\.devpatf\.warrener:\/oauth\/callback\?code=[^&]+&state=st$/);
      const code = new URL(c.body.redirectTo).searchParams.get('code')!;
      const t = await http()
        .post('/oauth/token')
        .type('form')
        .send({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'warrener-android', code_verifier: verifier })
        .expect(200);
      expect(t.body.refresh_token).toBeTruthy();
    });
  });

  describe('device authorization grant', () => {
    it('pending → slow_down → approved → tokens; single use', async () => {
      const dc = await http().post('/oauth/device/code').type('form').send({ client_id: 'warrener-desktop' }).expect(200);
      expect(dc.body).toMatchObject({ expires_in: 600, interval: 5, verification_uri: 'http://localhost:3300/#/device' });
      expect(dc.body.user_code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
      expect(dc.body.verification_uri_complete).toContain(dc.body.user_code);
      const poll = () => http().post('/oauth/token').type('form').send({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: dc.body.device_code, client_id: 'warrener-desktop' });
      expect((await poll().expect(400)).body.error).toBe('authorization_pending');
      expect((await poll().expect(400)).body.error).toBe('slow_down');
      const info = await admin.get(`/api/v1/oauth/device/${dc.body.user_code.toLowerCase()}`).expect(200);
      expect(info.body).toMatchObject({ clientId: 'warrener-desktop', clientName: 'Warrener Desktop' });
      await admin.post(`/api/v1/oauth/device/${dc.body.user_code}`).send({ approve: true }).expect(200);
      const t = await poll().expect(200);
      expect(t.body.access_token).toBeTruthy();
      expect((await poll().expect(400)).body.error).toBe('invalid_grant');
      await admin.get(`/api/v1/oauth/device/${dc.body.user_code}`).expect(404);
    });

    it('denied requests return access_denied', async () => {
      const dc = await http().post('/oauth/device/code').type('form').send({ client_id: 'wrn-cli' }).expect(200);
      await admin.post(`/api/v1/oauth/device/${dc.body.user_code}`).send({ approve: false }).expect(200);
      const r = await http().post('/oauth/token').type('form').send({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: dc.body.device_code, client_id: 'wrn-cli' }).expect(400);
      expect(r.body.error).toBe('access_denied');
    });

    it('rejects unknown clients and grant types', async () => {
      expect((await http().post('/oauth/device/code').type('form').send({ client_id: 'nope' }).expect(401)).body.error).toBe('invalid_client');
      expect((await http().post('/oauth/token').type('form').send({ grant_type: 'password', client_id: 'wrn-cli' }).expect(400)).body.error).toBe('unsupported_grant_type');
    });
  });
});
