// SPDX-License-Identifier: Apache-2.0
// The relay view against a scripted host: saved history and open questions
// across chat switches and page reloads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect } from '@playwright/test';

const user = (uuid, parentUuid, text) =>
  JSON.stringify({ type: 'user', uuid, parentUuid, message: { role: 'user', content: text } });
const question = (uuid, parentUuid, id) =>
  JSON.stringify({
    type: 'assistant', uuid, parentUuid,
    message: { id: 'm-' + uuid, role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion',
      input: { questions: [{ question: 'Pick one', header: 'Q', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] } }] },
  });

// Opens the built client with a scripted relay. `files` maps a session id to
// its saved lines; `open` lists the permission requests the host holds.
async function start(t, { files, open = [] }) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => {
    localStorage.setItem('chat_accounts', JSON.stringify([{ username: 'dev', token: 'dev' }]));
  });
  await page.route('http://localhost/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const id = path.match(/^\/api\/sessions\/([^/]+)\/history$/)?.[1];
    if (id) return route.fulfill({ json: { lines: files[id] ?? [], totalLines: (files[id] ?? []).length } });
    if (path.startsWith('/api/')) return route.fulfill({ json: {} });
    return route.fulfill({
      path: fileURLToPath(new URL('../../client/dist' + (path === '/' ? '/index.html' : path), import.meta.url)),
    });
  });
  const host = { send: () => {} };
  await page.routeWebSocket('ws://localhost/ws*', (socket) => {
    host.send = (msg) => socket.send(JSON.stringify(msg));
    socket.onMessage((data) => {
      if (JSON.parse(data).type !== 'list_sessions') return;
      host.send({
        type: 'session_list', hostCwd: '/p',
        sessions: Object.keys(files).map((id) => ({ id, title: id, ts: Date.now() })),
      });
      for (const request of open) host.send(request);
    });
    host.send({ type: 'host_status', connected: true });
  });
  return { page, host };
}

const select = (page, id) => page.locator('.session').filter({ hasText: id }).click();

test('saved history shows the branch that ends at the last record, and a reload shows the file as it is now', async (t) => {
  const files = {
    one: [user('a', null, 'first'), user('x', 'a', 'abandoned'), user('b', 'a', 'second')],
  };
  const { page } = await start(t, { files });
  await page.goto('http://localhost/?acp=0');
  await select(page, 'one');
  await expect(page.locator('.user-text')).toHaveText(['first', 'second']);

  // Going back to "first" and continuing starts another branch in the same file.
  files.one = [...files.one, user('y', 'a', 'third')];
  await page.reload();
  await select(page, 'one');
  await expect(page.locator('.user-text')).toHaveText(['first', 'third']);
});

test('a question asked in a chat the user is not viewing stays open, also after a reload', async (t) => {
  const request = { type: 'permission_request', sessionId: 'two', toolUseId: 'q1', toolName: 'AskUserQuestion' };
  const files = { one: [user('a', null, 'hello')], two: [user('b', null, 'ask me')] };
  const open = [];
  const { page, host } = await start(t, { files, open });
  await page.goto('http://localhost/?acp=0');
  await select(page, 'one');
  await expect(page.locator('.user-text')).toHaveText(['hello']);

  const line = question('c', 'b', 'q1');
  files.two.push(line);
  open.push(request);
  host.send({ type: 'claude_line', sessionId: 'two', line });
  host.send(request);
  await select(page, 'two');
  await expect(page.locator('.qblock .tag')).toHaveText('awaiting');

  await page.reload();
  await select(page, 'two');
  await expect(page.locator('.qblock .tag')).toHaveText('awaiting');
  await page.getByRole('button', { name: 'A', exact: true }).click();
  await expect(page.locator('.qblock .tag')).toHaveText('answered');
});

test('another chat opens at its latest message, whatever the scroll in the previous one', async (t) => {
  const long = (p) => Array.from({ length: 60 }, (_, i) => user(p + i, i ? p + (i - 1) : null, p + ' ' + i));
  const { page } = await start(t, { files: { one: long('a'), two: long('b') } });
  await page.goto('http://localhost/?acp=0');
  const list = page.locator('.chat-main .list');
  const atBottom = () => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  await select(page, 'one');
  await expect(page.locator('.user-text').last()).toHaveText('a 59');
  await expect.poll(atBottom).toBe(true);
  await list.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await select(page, 'two');
  await expect(page.locator('.user-text').last()).toHaveText('b 59');
  await expect.poll(atBottom).toBe(true);
});
