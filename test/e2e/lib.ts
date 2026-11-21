import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request, type APIRequestContext } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, '../..');
export const BASE = process.env.E2E_URL ?? 'http://192.0.2.103:3300';
export const WRN = process.env.WRN ?? resolve(REPO, 'go/bin/wrn');
const labState = (f: string) => {
  try {
    return readFileSync(resolve(REPO, 'test/lab/.state', f), 'utf8').trim();
  } catch {
    return '';
  }
};
export const EMAIL = process.env.E2E_EMAIL ?? 'admin@lab.warrener.test';
/** The lab admin password (test/lab/.state/admin-password); the setup test uses it for a fresh server. */
export const PASSWORD = process.env.E2E_PASSWORD ?? labState('admin-password');
export const MACHINE_KEY = process.env.E2E_MACHINE_KEY ?? labState('machine-key');
export const STORAGE = resolve(here, '.auth/admin.json');

/** Admin API client with a cookie session (CSRF header like the dashboard). */
export async function adminApi(): Promise<APIRequestContext> {
  const ctx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-Warrener-Client': 'web' } });
  const r = await ctx.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
  if (!r.ok()) throw new Error(`login failed: ${r.status()} ${await r.text()}`);
  return ctx;
}

export const rand = () => Math.random().toString(36).slice(2, 8);
