// Screenshots of every main screen (light/dark × desktop/mobile) against the dev server.
// Usage: node scripts/screenshots.mjs [baseUrl] [filter] [outDir]
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const base = process.argv[2] || 'http://127.0.0.1:5180';
const filter = process.argv[3] || '';
const out = process.argv[4] || 'docs/screenshots';
const suffix = process.env.LOCALE ? `-${process.env.LOCALE}` : '';
const themes = (process.env.THEMES || 'light,dark').split(',');
const viewports = (process.env.VIEWPORTS || 'desktop,mobile').split(',');
const VP = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } };
const email = process.env.WRN_EMAIL || 'alice@example.com';
const password = process.env.WRN_PASSWORD || 'demo-password';
const full = process.env.FULL === '1';

const adminPages = [
  ['login', '/#/login', { auth: false }],
  ['setup', '/#/setup', { auth: false }],
  ['overview', '/#/'],
  ['networks', '/#/networks'],
  ['network-detail', '/#/networks', { click: 'a[href^="#/networks/"]' }],
  ['machines', '/#/machines'],
  ['devices', '/#/devices'],
  ['peer-detail', '/#/machines', { click: 'tbody tr[data-clickable="true"] td:first-child' }],
  ['routes', '/#/routes'],
  ['access', '/#/access'],
  ['policy-editor', '/#/access', { click: '[role="link"]' }],
  ['policy-tester', '/#/access?tab=tester', { tester: true }],
  ['users', '/#/users'],
  ['groups', '/#/users?tab=groups'],
  ['keys', '/#/keys'],
  ['key-created', '/#/keys?new=1', { createKey: true }],
  ['gateways', '/#/gateways'],
  ['audit', '/#/audit'],
  ['settings', '/#/settings'],
  ['oidc', '/#/settings?tab=oidc'],
  ['apikeys', '/#/settings?tab=apiKeys'],
  ['palette', '/#/', { palette: true }],
  ['consent', '/#/oauth/consent?request=demo'],
  ['device-code', '/#/device?user_code=WXYZ-1234', { deviceLookup: true }],
];

const memberPages = [
  ['member-devices', '/#/'],
  ['member-resources', '/#/resources'],
  ['member-connect', '/#/connect'],
  ['member-settings', '/#/settings'],
];
const pages = process.env.MEMBER === '1' ? memberPages : adminPages;
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const errors = [];
for (const theme of themes) {
  for (const vpName of viewports) {
    const ctx = await browser.newContext({ viewport: VP[vpName], deviceScaleFactor: vpName === 'mobile' ? 2 : 1, colorScheme: theme, reducedMotion: process.env.REDUCED === '1' ? 'reduce' : 'no-preference' });
    await ctx.addInitScript(
      ([th, loc]) => {
        localStorage.setItem('warrener.theme', th);
        if (loc) localStorage.setItem('warrener.locale', loc);
      },
      [theme, process.env.LOCALE || ''],
    );
    const page = await ctx.newPage();
    page.on('console', (m) => m.type() === 'error' && errors.push(`${theme}/${vpName}: ${m.text()}`));
    page.on('pageerror', (e) => errors.push(`${theme}/${vpName}: ${e.message}`));
    page.on('response', (r) => r.status() >= 400 && errors.push(`${theme}/${vpName}: HTTP ${r.status()} ${r.request().method()} ${r.url().replace(base, '')}`));
    let authed = false;
    for (const [name, path, opt = {}] of pages) {
      if (filter && !name.includes(filter)) continue;
      if (opt.auth === false) {
        if (authed) {
          await page.goto(base + '/#/');
          await page.evaluate(() => fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'X-Warrener-Client': 'web' } }));
          authed = false;
        }
      } else if (!authed) {
        await page.goto(base + '/#/login');
        await page.fill('input[type=email]', email);
        await page.fill('input[type=password]', password);
        await page.click('button[type=submit]');
        const totp = await page.waitForSelector('input[autocomplete="one-time-code"]', { timeout: 2500 }).catch(() => null);
        if (totp) {
          await totp.fill('123456');
          await page.click('button[type=submit]');
        }
        await page.waitForURL((u) => !u.hash.startsWith('#/login'), { timeout: 8000 });
        authed = true;
      }
      await page.goto(base + path);
      await page.waitForTimeout(900);
      if (opt.click) {
        await page.click(opt.click);
        await page.waitForTimeout(900);
      }
      if (opt.tester) {
        const selects = page.locator('form select');
        await selects.nth(1).selectOption({ index: 1 });
        await selects.nth(3).selectOption({ index: 1 });
        await page.click('form button[type=submit]');
        await page.waitForTimeout(1600);
      }
      if (opt.createKey) {
        await page.fill('dialog input[placeholder]', 'office-servers');
        await page.click('dialog button[type=submit]');
        await page.waitForTimeout(900);
      }
      if (opt.palette) {
        await page.keyboard.press('Control+k');
        await page.waitForTimeout(400);
        await page.keyboard.type('web');
        await page.waitForTimeout(500);
      }
      if (opt.deviceLookup) {
        await page.click('button[type=submit]');
        await page.waitForTimeout(900);
      }
      const file = `${out}/${name}-${theme}-${vpName}${suffix}.png`;
      await page.screenshot({ path: file, fullPage: full });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      console.log(file + (overflow ? '  !! horizontal overflow' : ''));
    }
    await ctx.close();
  }
}
await browser.close();
if (errors.length) console.log('ERRORS:\n' + [...new Set(errors)].join('\n'));
