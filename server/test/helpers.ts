import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes, createHash } from 'crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadConfig } from '../src/config/configuration';
import { runMigrations } from '../src/database/migrator';

export type Agent = ReturnType<typeof request.agent>;

export async function resetDatabase(): Promise<void> {
  const pool = new Pool({ connectionString: loadConfig().databaseUrl });
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  await pool.end();
  await runMigrations(loadConfig().databaseUrl, 'up', () => undefined);
}

export async function createApp(): Promise<INestApplication> {
  await resetDatabase();
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: ['error'] });
  configureApp(app, loadConfig());
  await app.init();
  return app;
}

/** A cookie-keeping agent that sends the CSRF header. */
export function web(app: INestApplication): Agent {
  return request.agent(app.getHttpServer()).set('X-Warrener-Client', 'web');
}

export const ADMIN = { email: 'admin@example.org', displayName: 'Admin', password: 'admin-password-1' };

export async function setupAdmin(app: INestApplication): Promise<Agent> {
  const a = web(app);
  await a.post('/api/v1/setup').send(ADMIN).expect(201);
  return a;
}

export async function loginAs(app: INestApplication, email: string, password: string): Promise<Agent> {
  const a = web(app);
  await a.post('/api/v1/auth/login').send({ email, password }).expect(200);
  return a;
}

export const wgKey = () => randomBytes(32).toString('base64');

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** Full device-code flow with the given logged-in browser agent; returns the token response. */
export async function deviceLogin(app: INestApplication, browser: Agent, clientId = 'wrn-cli') {
  const http = request(app.getHttpServer());
  const dc = await http.post('/oauth/device/code').type('form').send({ client_id: clientId }).expect(200);
  await browser.post(`/api/v1/oauth/device/${dc.body.user_code}`).send({ approve: true }).expect(200);
  const tok = await http
    .post('/oauth/token')
    .type('form')
    .send({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: dc.body.device_code, client_id: clientId })
    .expect(200);
  return tok.body as { access_token: string; refresh_token: string };
}

export async function createNetwork(admin: Agent, slug: string, extra: Record<string, unknown> = {}) {
  const r = await admin.post('/api/v1/networks').send({ name: slug, slug, ...extra }).expect(201);
  return r.body as { id: string; ipv4Cidr: string; ipv6Cidr: string };
}

export async function enrollGateway(app: INestApplication, admin: Agent) {
  const k = await admin.post('/api/v1/enrollment-keys').send({ kind: 'gateway', name: 'gw', reusable: false }).expect(201);
  const r = await request(app.getHttpServer())
    .post('/api/agent/v1/enroll')
    .send({ enrollmentKey: k.body.token, publicKey: wgKey(), hostname: 'gw1', endpoint: 'gw.example.org:51820' })
    .expect(201);
  return r.body as { gatewayId: string; token: string };
}

export async function enrollMachine(app: INestApplication, keyToken: string, hostname: string, extra: Record<string, unknown> = {}) {
  const r = await request(app.getHttpServer())
    .post('/api/agent/v1/enroll')
    .send({ enrollmentKey: keyToken, publicKey: wgKey(), hostname, os: 'linux', version: '0.1.0', ...extra })
    .expect(201);
  return r.body as { peerId: string; token: string; name: string; ipv4: string; ipv6: string };
}
