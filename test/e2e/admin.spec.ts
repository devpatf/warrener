// Dashboard flows against the real server: networks, enrollment keys, routes, policies + tester.
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { adminApi, BASE, MACHINE_KEY, rand } from './lib';

test('create a network', async ({ page }) => {
  const slug = `e2e-${rand()}`;
  await page.goto('/#/networks');
  await page.getByRole('button', { name: 'New network' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill(slug);
  const slugField = dialog.getByLabel('Slug');
  if ((await slugField.inputValue()) !== slug) await slugField.fill(slug);
  await dialog.getByRole('button', { name: /create|new network/i }).last().click();
  await expect(page.getByText(`Network “${slug}” created`)).toBeVisible();
  const api = await adminApi();
  const nets = await (await api.get('/api/v1/networks')).json();
  const net = nets.items.find((n: { slug: string }) => n.slug === slug);
  expect(net, 'network exists in the API').toBeTruthy();
  expect(net.ipv4Cidr).toMatch(/^100\.\d+\.0\.0\/16$/);
  expect((await api.delete(`/api/v1/networks/${net.id}`)).ok()).toBeTruthy();
});

test('enrollment key dialog shows the key once', async ({ page }) => {
  const name = `e2e-key-${rand()}`;
  await page.goto('/#/keys');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Network').selectOption({ label: 'Lab' });
  await dialog.getByRole('button', { name: 'Create key' }).click();
  await expect(page.getByRole('dialog').getByText('Key created')).toBeVisible();
  await expect(page.getByRole('dialog').getByText(/wek_[A-Za-z0-9_-]{20,}/).first()).toBeVisible();
  await expect(page.getByRole('dialog').getByText(/wrn up --server .* --key wek_/).first()).toBeVisible();
  await page.getByRole('button', { name: 'I have copied the key' }).click();
  await expect(page.getByRole('cell', { name })).toBeVisible();
  const api = await adminApi();
  const key = (await (await api.get('/api/v1/enrollment-keys')).json()).items.find((k: { name: string }) => k.name === name);
  expect(key.token, 'the list never contains the secret').toBeUndefined();
  expect((await api.delete(`/api/v1/enrollment-keys/${key.id}`)).ok()).toBeTruthy();
});

test('approve an advertised route', async ({ page }) => {
  expect(MACHINE_KEY, 'machine key from test/lab/.state').toMatch(/^wek_/);
  // A router enrolls through the agent API (no tunnel needed) and advertises a subnet → pending.
  const cidr = `10.233.${Math.floor(Math.random() * 250)}.0/24`;
  const name = `e2e-router-${rand()}`;
  const enroll = await (
    await fetch(`${BASE}/api/agent/v1/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enrollmentKey: MACHINE_KEY, publicKey: randomBytes(32).toString('base64'), hostname: name, name, os: 'linux', version: 'e2e', advertiseRoutes: [cidr], tags: ['router'] }),
    })
  ).json();
  expect(enroll.peerId).toBeTruthy();
  try {
    await page.goto('/#/routes');
    const row = page.getByRole('article').filter({ hasText: cidr }); // pending routes are cards
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText(`${cidr} approved`)).toBeVisible();
    const api = await adminApi();
    const routes = await (await api.get('/api/v1/routes')).json();
    expect(routes.items.find((r: { cidr: string }) => r.cidr === cidr).status).toBe('approved');
  } finally {
    const api = await adminApi();
    await api.delete(`/api/v1/peers/${enroll.peerId}`);
  }
});

test('policy editor saves a policy and the tester explains it', async ({ page }) => {
  const name = `e2e-policy-${rand()}`;
  await page.goto('/#/access');
  await page.getByRole('button', { name: 'New policy' }).first().click();
  await page.getByLabel('Name').fill(name);
  const cols = page.locator('form [data-filled]');
  // sources: tag client
  await cols.nth(0).getByRole('button', { name: 'Add' }).click();
  await cols.nth(0).getByRole('button', { name: 'Tag', exact: true }).click();
  await cols.nth(0).getByLabel('Value').fill('client');
  await cols.nth(0).getByLabel('Value').press('Enter');
  // destinations: peer m2
  await cols.nth(1).getByRole('button', { name: 'Add' }).click();
  await cols.nth(1).getByRole('button', { name: 'Peer', exact: true }).click();
  const pick = cols.nth(1).getByLabel('Value');
  await pick.selectOption((await pick.locator('option', { hasText: /^m2 · / }).getAttribute('value'))!);
  await cols.nth(1).getByRole('button', { name: 'Add', exact: true }).last().click();
  // services: tcp 8443
  await cols.nth(2).getByRole('button', { name: 'Add' }).click();
  await cols.nth(2).getByLabel('Ports').fill('8443');
  await cols.nth(2).getByLabel('Ports').press('Enter');
  await page.getByRole('button', { name: 'Create policy' }).click();
  await expect(page.getByText('Policy created')).toBeVisible();

  const api = await adminApi();
  const pol = (await (await api.get('/api/v1/policies')).json()).items.find((p: { name: string }) => p.name === name);
  try {
    expect(pol.sources).toEqual([{ type: 'tag', value: 'client' }]);
    expect(pol.services).toEqual([{ protocol: 'tcp', ports: '8443' }]);

    // tester: m1 → m2 tcp/8443 allowed by the new policy; tcp/8444 denied
    await page.goto('/#/access?tab=tester');
    const peers = (await (await api.get('/api/v1/peers?kind=machine')).json()).items as { id: string; name: string }[];
    const id = (n: string) => peers.find((p) => p.name === n)!.id;
    await page.getByLabel('From', { exact: true }).first().selectOption('peer'); // kind, then the peer
    await page.getByLabel('From', { exact: true }).last().selectOption(id('m1'));
    await page.getByLabel('To', { exact: true }).first().selectOption('peer');
    await page.getByLabel('To', { exact: true }).last().selectOption(id('m2'));
    await page.getByLabel('Protocol', { exact: true }).selectOption('tcp');
    await page.getByLabel('Port', { exact: true }).fill('8443');
    await page.getByRole('button', { name: 'Test' }).click();
    await expect(page.getByText('Allowed', { exact: true })).toBeVisible();
    await expect(page.getByText(name)).toBeVisible();
    await page.getByLabel('Port', { exact: true }).fill('8444');
    await page.getByRole('button', { name: 'Test' }).click();
    await expect(page.getByText('Denied', { exact: true })).toBeVisible();
  } finally {
    await api.delete(`/api/v1/policies/${pol.id}`);
  }
});
