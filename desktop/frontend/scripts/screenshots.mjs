// Renders the mocked UI (VITE_MOCK=1 build in dist-mock/) in every state, light and dark.
//   npm run build:mock && npm run screenshots -- [--out DIR] [--only connected,expired] [--scale 2]
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { preview } from 'vite';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const out = resolve(opt('out', 'screenshots'));
const only = opt('only', '')?.split(',').filter(Boolean);
const scale = Number(opt('scale', '2'));
const themes = opt('themes', 'light,dark').split(',');
const lang = opt('lang', 'en');

const scenarios = [
  { name: 'setup', s: 'setup' },
  { name: 'daemon', s: 'daemon' },
  { name: 'daemon-windows', s: 'daemon', os: 'windows' },
  { name: 'permission-windows', s: 'permission', os: 'windows' },
  { name: 'update', s: 'connected', extra: '&update=1' },
  { name: 'off', s: 'off' },
  { name: 'disconnected', s: 'disconnected' },
  { name: 'signin', s: 'signin' },
  { name: 'connecting', s: 'connecting' },
  { name: 'connected', s: 'connected' },
  { name: 'route-all', s: 'connected', extra: '&routeAll=1' },
  { name: 'route-all-denied', s: 'connected', extra: '&routeAll=1&internet=0' },
  { name: 'route-all-macos', s: 'connected', os: 'darwin', extra: '&routeAll=1' },
  { name: 'route-all-exit', s: 'connected', extra: '&routeAll=1&exit=x-web' },
  { name: 'route-all-exit-unavailable', s: 'connected', extra: '&routeAll=1&exit=x-gone' },
  { name: 'route-all-wayout', s: 'connected', extra: '&routeAll=1&exit=x-web', click: '.wayout .picker-btn', wait: '.wayout-item' },
  { name: 'route-all-denied-wayout', s: 'connected', extra: '&routeAll=1&internet=0', click: '.wayout .picker-btn', wait: '.wayout-item' },
  { name: 'expiring', s: 'expiring' },
  { name: 'expired', s: 'expired' },
  { name: 'error', s: 'error' },
  { name: 'settings', s: 'connected', click: 'button[aria-label="Settings"]' },
  { name: 'networks', s: 'connected', click: '.picker-btn', wait: '.popover-item' },
].filter((x) => !only?.length || only.includes(x.name));

mkdirSync(out, { recursive: true });
const server = await preview({ preview: { port: 5191, strictPort: true, host: '127.0.0.1' }, build: { outDir: 'dist-mock' }, logLevel: 'warn' });
const base = 'http://127.0.0.1:5191/';
const browser = await chromium.launch();
try {
  for (const theme of themes) {
    const ctx = await browser.newContext({ viewport: { width: 380, height: 620 }, deviceScaleFactor: scale, colorScheme: theme, reducedMotion: 'reduce', locale: lang });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.error(`[${theme}] page error:`, e.message));
    for (const sc of scenarios) {
      await page.goto(`${base}?s=${sc.s}&still=1&lang=${lang}${sc.os ? `&os=${sc.os}` : ''}${sc.extra ?? ''}`);
      await page.waitForSelector('#root > *');
      await page.evaluate(() => document.fonts.ready);
      if (sc.click) await page.click(sc.click);
      if (sc.wait) await page.waitForSelector(sc.wait);
      await page.waitForTimeout(350);
      const file = `${out}/${sc.name}-${theme}.png`;
      await page.screenshot({ path: file });
      console.log(file);
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}
