// The full OAuth browser login of the CLI: `wrn login` (PKCE, loopback redirect) → sign in + consent
// in the browser → the CLI receives tokens → `wrn network ls` works with them.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { BASE, EMAIL, PASSWORD, REPO, WRN } from './lib';

test.use({ storageState: { cookies: [], origins: [] } }); // a fresh browser: the login page comes first

test('wrn login via browser (authorization code + PKCE)', async ({ page }) => {
  expect(existsSync(WRN), `wrn binary at ${WRN} (cd go && ../scripts/go build -o bin/wrn ./cmd/wrn)`).toBeTruthy();
  const home = mkdtempSync(join(tmpdir(), 'wrn-e2e-'));
  const urlFile = join(home, 'authorize-url');
  const env = { ...process.env, XDG_CONFIG_HOME: home, HOME: home, BROWSER: resolve(REPO, 'test/e2e/capture-url.sh'), WRN_E2E_URL_FILE: urlFile, NO_COLOR: '1' };
  delete env.WARRENER_API_KEY;
  const cli = spawn(WRN, ['login', '--server', BASE], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  cli.stdout.on('data', (d) => (output += d));
  cli.stderr.on('data', (d) => (output += d));
  const exited = new Promise<number>((res) => cli.on('exit', (code) => res(code ?? -1)));
  try {
    await expect.poll(() => existsSync(urlFile), { timeout: 15_000 }).toBeTruthy();
    const authorize = readFileSync(urlFile, 'utf8').trim();
    expect(authorize).toContain(`${BASE}/oauth/authorize?`);
    expect(authorize).toContain('code_challenge_method=S256');
    expect(authorize).toMatch(/redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fcallback/);

    await page.goto(authorize);
    await expect(page).toHaveURL(/#\/login\?returnTo=/);
    await page.getByLabel('Email').fill(EMAIL);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(/#\/oauth\/consent/);
    await expect(page.getByText('Allow access?')).toBeVisible();
    await page.getByRole('button', { name: 'Allow' }).click();
    // the browser lands on the CLI's loopback listener
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\/callback/);
    expect(await exited, output).toBe(0);
    expect(output).toContain(`Signed in to ${BASE} as ${EMAIL}`);

    const creds = join(home, 'warrener', 'credentials.json');
    expect(existsSync(creds)).toBeTruthy();
    expect(statSync(creds).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(creds, 'utf8'));
    expect(JSON.stringify(saved)).toMatch(/refresh/i);

    const ls = spawnSync(WRN, ['network', 'ls'], { env, encoding: 'utf8' });
    expect(ls.status, ls.stderr).toBe(0);
    expect(ls.stdout).toContain('lab.warrener.internal');

    const out = spawnSync(WRN, ['logout'], { env, encoding: 'utf8' });
    expect(out.status, out.stderr).toBe(0);
    expect(existsSync(creds)).toBeFalsy();
  } finally {
    cli.kill();
    rmSync(home, { recursive: true, force: true });
  }
});
