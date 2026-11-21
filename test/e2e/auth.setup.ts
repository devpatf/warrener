// First admin (setup page) on a fresh server, otherwise the login page. Saves the session for the flows.
import { expect, test as setup } from '@playwright/test';
import { EMAIL, PASSWORD, STORAGE } from './lib';

setup('setup or sign in through the UI', async ({ page, request }) => {
  expect(PASSWORD, 'admin password (E2E_PASSWORD or test/lab/.state/admin-password)').not.toBe('');
  const { needsSetup } = await (await request.get('/api/v1/setup/status')).json();
  await page.goto('/');
  if (needsSetup) {
    await expect(page).toHaveURL(/#\/setup/);
    await page.getByLabel('Your name').fill('Lab Admin');
    await page.getByLabel('Email').fill(EMAIL);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Repeat password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create administrator' }).click();
  } else {
    await expect(page).toHaveURL(/#\/login/);
    await page.getByLabel('Email').fill(EMAIL);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  const me = await page.request.get('/api/v1/auth/me');
  expect((await me.json()).user.email).toBe(EMAIL);
  await page.context().storageState({ path: STORAGE });
});
