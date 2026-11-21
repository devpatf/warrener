// Rasterises desktop/assets/warrener.svg into the PNGs the app embeds and the packages install:
//   assets/warrener-{32,48,64,128,256,512}.png and the tray icons assets/tray-{connected,idle,alert}.png.
//   node scripts/icons.mjs   (run from desktop/frontend; uses Playwright's Chromium)
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const assets = resolve(import.meta.dirname, '../../assets');
const svg = readFileSync(`${assets}/warrener.svg`, 'utf8');

const idle = svg
  .replace('#14868a', '#6b7682')
  .replace('#0a4a52', '#434c57')
  .replace('#7ff2e8', '#ffffff')
  .replace('#0d6267', '#4a535e');
const badge = (s) =>
  s.replace('</svg>', '<circle cx="50" cy="14" r="11" fill="#e8a33a" stroke="#ffffff" stroke-width="3"/><rect x="48.6" y="7.5" width="2.8" height="8" rx="1.4" fill="#3a2a0c"/><circle cx="50" cy="19.2" r="1.6" fill="#3a2a0c"/></svg>');

const jobs = [
  ...[32, 48, 64, 128, 256, 512].map((size) => ({ file: `warrener-${size}.png`, svg, size })),
  { file: 'tray-connected.png', svg, size: 64 },
  { file: 'tray-idle.png', svg: idle, size: 64 },
  { file: 'tray-alert.png', svg: badge(idle), size: 64 },
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const j of jobs) {
  await page.setViewportSize({ width: j.size, height: j.size });
  const body = j.svg.replace(/width="\d+" height="\d+"/, `width="${j.size}" height="${j.size}"`);
  await page.setContent(`<html><body style="margin:0;background:transparent">${body}</body></html>`);
  const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: j.size, height: j.size } });
  writeFileSync(`${assets}/${j.file}`, png);
  console.log(j.file, png.length);
}
await browser.close();
