// Browser e2e against a real Warrener server (default: the labhub lab, see test/lab/README.md).
//   npx playwright test -c test/e2e
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  testDir: '.',
  outputDir: at('./.results'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_URL ?? 'http://192.0.2.103:3300',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    { name: 'flows', testMatch: /.*\.spec\.ts/, dependencies: ['setup'], use: { storageState: at('./.auth/admin.json') } },
  ],
});
