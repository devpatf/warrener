import { INestApplication } from '@nestjs/common';
import { createSign, generateKeyPairSync, randomBytes } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { Agent, createApp, setupAdmin } from './helpers';

/** Minimal OIDC provider: discovery, JWKS, token endpoint issuing RS256 id_tokens. */
function mockIdp() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, Record<string, unknown>>();
  let issuer = '';
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims: Record<string, unknown>) => {
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const body = b64(claims);
    const s = createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey).toString('base64url');
    return `${head}.${body}.${s}`;
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (o: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') return json({ keys: [jwk] });
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        const c = codes.get(form.get('code') ?? '');
        if (!c) {
          res.statusCode = 400;
          return json({ error: 'invalid_grant' });
        }
        const now = Math.floor(Date.now() / 1000);
        json({ access_token: 'at', token_type: 'Bearer', expires_in: 300, id_token: sign({ iss: issuer, aud: 'warrener', iat: now, exp: now + 300, ...c }) });
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  return {
    async start() {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return issuer;
    },
    stop: () => new Promise<void>((r) => server.close(() => r())),
    /** Simulates the user logging in at the IdP; returns the code. */
    grant(claims: Record<string, unknown>) {
      const code = randomBytes(8).toString('hex');
      codes.set(code, claims);
      return code;
    },
  };
}

describe('OIDC upstream login (e2e, mock IdP)', () => {
  let app: INestApplication;
  let admin: Agent;
  const idp = mockIdp();

  beforeAll(async () => {
    const issuer = await idp.start();
    app = await createApp();
    admin = await setupAdmin(app);
    await admin.post('/api/v1/oidc-providers').send({ name: 'Mock', slug: 'mock', issuer, clientId: 'warrener', clientSecret: 'secret', groupsClaim: 'groups', autoCreate: true, requireApproval: false }).expect(201);
  });
  afterAll(async () => {
    await app.close();
    await idp.stop();
  });

  async function login(claims: Record<string, unknown>, returnTo = '/#/peers') {
    const browser = request.agent(app.getHttpServer());
    const start = await browser.get(`/api/v1/auth/oidc/mock/start?returnTo=${encodeURIComponent(returnTo)}`).expect(302);
    const auth = new URL(start.headers.location);
    expect(auth.pathname).toBe('/authorize');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('redirect_uri')).toBe('http://localhost:3300/api/v1/auth/oidc/mock/callback');
    const code = idp.grant({ nonce: auth.searchParams.get('nonce'), ...claims });
    const cb = await browser.get(`/api/v1/auth/oidc/mock/callback?code=${code}&state=${auth.searchParams.get('state')}`).expect(302);
    return { browser, location: cb.headers.location as string };
  }

  it('lists the provider publicly', async () => {
    const r = await request(app.getHttpServer()).get('/api/v1/auth/providers').expect(200);
    expect(r.body.providers).toEqual([{ slug: 'mock', name: 'Mock' }]);
  });

  it('auto-creates the user, syncs groups and logs in', async () => {
    const { browser, location } = await login({ sub: 'u-1', email: 'Olivia@Example.org', email_verified: true, name: 'Olivia', groups: ['ops', 'family'] });
    expect(location).toBe('/#/peers');
    const me = await browser.get('/api/v1/auth/me').expect(200);
    expect(me.body.user).toMatchObject({ email: 'olivia@example.org', source: 'oidc', role: 'member', displayName: 'Olivia' });
    const groups = (await admin.get('/api/v1/groups').expect(200)).body.items;
    expect(groups.filter((g: { source: string }) => g.source === 'oidc').map((g: { name: string }) => g.name).sort()).toEqual(['family', 'ops']);
    expect(me.body.user.groupIds).toHaveLength(2);
    // next login with fewer groups removes the synced membership
    const again = await login({ sub: 'u-1', email: 'olivia@example.org', email_verified: true, groups: ['ops'] });
    expect((await again.browser.get('/api/v1/auth/me').expect(200)).body.user.groupIds).toHaveLength(1);
  });

  it('rejects a bad state and never links to a local account', async () => {
    const browser = request.agent(app.getHttpServer());
    const start = await browser.get('/api/v1/auth/oidc/mock/start').expect(302);
    const nonce = new URL(start.headers.location).searchParams.get('nonce');
    const r = await browser.get(`/api/v1/auth/oidc/mock/callback?code=${idp.grant({ sub: 'x', nonce, email: 'x@example.org' })}&state=forged`).expect(302);
    expect(r.headers.location).toBe('/#/login?error=oidc_failed');
    const local = await login({ sub: 'attacker', email: 'admin@example.org', email_verified: true });
    expect(local.location).toBe('/#/login?error=account_exists');
  });

  it('requireApproval keeps new users pending', async () => {
    const p = (await admin.get('/api/v1/oidc-providers').expect(200)).body.items[0];
    await admin.patch(`/api/v1/oidc-providers/${p.id}`).send({ requireApproval: true }).expect(200);
    const { location } = await login({ sub: 'u-2', email: 'pat@example.org', email_verified: true });
    expect(location).toBe('/#/login?error=pending_approval');
    const users = (await admin.get('/api/v1/users?status=pending').expect(200)).body.items;
    expect(users.map((u: { email: string }) => u.email)).toEqual(['pat@example.org']);
  });
});
