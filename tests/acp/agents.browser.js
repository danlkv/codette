// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect } from '@playwright/test';

const agents = [
  { id: 'claude', name: 'Claude' },
  { id: 'codex', name: 'Codex' },
];

test('new session sends the chosen agent and does not carry over a queued model', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  const sent = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('chat_accounts', JSON.stringify([{ username: 'dev', token: 'dev' }]));
  });
  // Use the built application with a scripted host. No developer account or relay.
  await page.route('http://localhost/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return route.fulfill({ json: { lines: [], totalLines: 0 } });
    return route.fulfill({
      path: fileURLToPath(
        new URL('../../client/dist' + (path === '/' ? '/index.html' : path), import.meta.url),
      ),
    });
  });
  let list;
  await page.routeWebSocket('ws://localhost/ws*', (socket) => {
    list = (available, sessions = []) =>
      socket.send(
        JSON.stringify({
          type: 'session_list',
          agents: available,
          hostCwd: '/project',
          sessions,
        }),
      );
    socket.onMessage((data) => {
      const msg = JSON.parse(data);
      if (msg.type === 'list_sessions') list(undefined);
      if (msg.type === 'user') sent.push(msg);
    });
    socket.send(JSON.stringify({ type: 'host_status', connected: true }));
  });
  await page.goto('http://localhost/?acp=0');
  const start = page.getByRole('button', { name: 'Start', exact: true });
  const add = page.getByTitle('New session');
  const input = page.locator('textarea');
  await add.click();
  await expect(page.locator('.agent-picker')).toHaveCount(0);
  await start.click();
  await input.fill('/model sonnet');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  list(agents);
  await add.click();
  await page.getByRole('button', { name: 'Codex', exact: true }).click();
  await start.click();
  await expect(page.locator('.dot.ai')).toHaveAttribute('title', 'Codex');
  await input.fill('test message');
  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  assert.equal(sent[0].codette_settings.agentId, 'codex');
  assert.equal(sent[0].codette_settings.model, undefined);
  list(
    agents,
    agents.map(({ id }) => ({ id, agentId: id, title: 'Session', ts: Date.now() })),
  );
  await expect(page.locator('.agent-name')).toHaveText(['Claude', 'Codex']);
  assert.deepEqual(errors, []);
});
