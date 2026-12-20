// SPDX-License-Identifier: Apache-2.0
// The regular Codette app against a relay-less host, the demo agent and the
// terminal client. Requires a built client: npm run build --prefix client
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, devices } from 'playwright';
import { expect } from '@playwright/test';
import { terminal } from './terminal.js';

async function host(t) {
  const home = await mkdtemp(join(tmpdir(), 'codette-local-chat-'));
  const cwd = join(home, 'work');
  await mkdir(cwd);
  const server = terminal(t, home, ['--local', '--web', '--agent', 'demo', '--port', '0'], cwd);
  t.after(async () => {
    try {
      await server.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  const out = await server.wait('Local web:');
  return { home, cwd, url: out.match(/Local web: (\S+)/)[1] };
}

async function device(t, browser, url, options = {}) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  const sockets = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('websocket', (ws) => {
    sockets.push(ws.url());
    if (process.env.TRACE) {
      ws.on('framesent', (f) => console.log('>>', String(f.payload).slice(0, 150)));
      ws.on('framereceived', (f) => console.log('<<', String(f.payload).slice(0, 150)));
    }
  });
  await page.goto(url);
  return { page, errors, sockets, input: page.locator('textarea') };
}

// Tap the send button: on a phone, Enter inserts a newline.
const send = async ({ page, input }, text) => {
  await input.fill(text);
  await page.getByRole('button', { name: /^send/ }).click();
};
const session = (page, id) => page.locator(`button.session[title="${id}"]`);

test(
  'regular Codette shares live sessions with the terminal and other devices',
  { timeout: 60000 },
  async (t) => {
    const { home, cwd, url } = await host(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const laptop = await device(t, browser, url);
    const { page } = laptop;

    // Opening the workspace starts no agent.
    await expect(page.locator('.brand')).toHaveText('codette');
    await expect(page.getByText('Say something')).toBeVisible();
    assert.deepEqual(laptop.sockets, []);

    // The first message starts a live session. Its permission shows the
    // agent's options in the regular permission block.
    await send(laptop, 'ask');
    await expect(session(page, 'demo')).toBeVisible();
    await page.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.getByText('Hello from Codette!')).toBeVisible();
    await expect(page.locator('.perm')).toHaveCount(0);

    // A terminal joins the only live session and asks a question; the
    // browser answers it in the regular question block.
    const cli = terminal(t, home, ['chat'], cwd);
    await cli.wait('/help');
    cli.send('question');
    await page.getByRole('button', { name: 'Blue' }).click();
    await cli.wait('Selected color: blue');
    await expect(page.getByText('Selected color: blue')).toBeVisible();

    // A second session from the sidebar.
    await page.getByTitle('New session').click();
    await page.locator('.new-start').click();
    await send(laptop, 'hello two');
    await expect(session(page, 'demo-2')).toBeVisible();
    await expect(page.getByText('Echo: hello two')).toBeVisible();

    // Each session keeps its own draft.
    await laptop.input.fill('draft for two');
    await session(page, 'demo').click();
    await expect(page.getByText('Hello from Codette!')).toBeVisible();
    await expect(laptop.input).toHaveValue('');
    await session(page, 'demo-2').click();
    await expect(laptop.input).toHaveValue('draft for two');
    await laptop.input.fill('');

    // A reload returns to the selected session and joins it. The demo agent
    // keeps no saved history, so only later messages appear.
    await page.reload();
    await expect(page.locator('.session-row.active button.session')).toHaveAttribute('title', 'demo-2');
    await send(laptop, 'after reload');
    await expect(page.getByText('Echo: after reload')).toBeVisible();

    // With two live sessions the terminal asks which one to join.
    const ambiguous = terminal(t, home, ['chat'], cwd);
    assert.match(await ambiguous.failed(), /--session ID: demo, demo-2/);
    const second = terminal(t, home, ['chat', '--session', 'demo-2'], cwd);
    await second.wait('session demo-2');
    await second.quit();
    await cli.quit();

    // A phone answers a permission the laptop asked for, then interrupts a turn.
    const phone = await device(t, browser, url, devices['iPhone 13']);
    await phone.page.getByTitle('Toggle sessions').click();
    await session(phone.page, 'demo-2').click();
    // The phone joins; an open permission reaches it even if asked before.
    await expect(phone.page.locator('.session-row.active button.session')).toHaveAttribute('title', 'demo-2');
    await send(laptop, 'ask');
    await phone.page.getByRole('button', { name: 'Deny' }).click();
    await expect(page.getByText('Greeting skipped.')).toBeVisible();
    await expect(page.locator('.perm')).toHaveCount(0);

    await send(phone, 'ask');
    await expect(phone.page.locator('.perm')).toHaveCount(1);
    await phone.page.getByTitle('Toggle sessions').click();
    await session(phone.page, 'demo-2').locator('..').getByLabel('Session options').click();
    await phone.page.getByRole('button', { name: /interrupt/ }).click();
    await expect(page.locator('.perm')).toHaveCount(0);
    await expect(page.getByText('Greeting skipped.')).toHaveCount(2);

    assert.deepEqual([...laptop.errors, ...phone.errors], []);
  },
);

test('a failed join keeps the saved view and offers a retry', { timeout: 30000 }, async (t) => {
  const { url } = await host(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const first = await device(t, browser, url);
  await send(first, 'hello');
  await expect(first.page.getByText('Echo: hello')).toBeVisible();

  // The second device's resume fails once, as when the host refuses a replay.
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  let refuse = true;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((data) => {
      const message = JSON.parse(data);
      if (refuse && message.method === 'session/resume') {
        refuse = false;
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Join refused' } }));
      } else server.send(data);
    });
    server.onMessage((data) => ws.send(data));
  });
  await page.goto(url);
  await expect(page.getByText(/Could not join the live session: Join refused/)).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText(/Could not join/)).toHaveCount(0);
  await page.locator('textarea').fill('after retry');
  await page.getByRole('button', { name: /^send/ }).click();
  await expect(page.getByText('Echo: after retry')).toBeVisible();
});

test('an open page finds a session started in the terminal', { timeout: 30000 }, async (t) => {
  const { home, cwd, url } = await host(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { page, errors } = await device(t, browser, url);
  await expect(page.getByText('Say something')).toBeVisible();

  const cli = terminal(t, home, ['chat'], cwd);
  await cli.wait('/help');
  cli.send('ask');
  await cli.wait('Permission 1');
  await session(page, 'demo').click({ timeout: 10000 });
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();

  // After a reload the question is still open and answerable here.
  await page.reload();
  await expect(page.locator('.session-row.active button.session')).toHaveAttribute('title', 'demo');
  await page.getByRole('button', { name: 'Allow once' }).click();
  await cli.wait('Hello from Codette!');
  assert.deepEqual(errors, []);
});

test('pressing Enter twice on a new conversation starts one session', { timeout: 30000 }, async (t) => {
  const { url } = await host(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { page, input, errors } = await device(t, browser, url);
  await input.fill('hello');
  await input.press('Enter');
  await input.fill('again');
  await input.press('Enter');
  await expect(page.getByText('Echo: again')).toBeVisible();
  await expect(page.locator('button.session')).toHaveCount(1);
  await expect(input).toHaveValue('');
  assert.deepEqual(errors, []);
});

test('streaming preserves inline previews and renders Codex terminal updates', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const sessionId = 'sample';
  let reads = 0;
  await page.route('http://localhost/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/sessions') return route.fulfill({ json: {
      agents: ['codex', 'claude'], hostCwd: '/work',
      sessions: [{ id: sessionId, title: 'Preview', agentId: 'codex', agentState: 'running', saved: false }],
    } });
    if (path.endsWith('/file')) {
      reads++;
      return route.fulfill({ json: { content: 'example' } });
    }
    if (path.startsWith('/api/')) return route.fulfill({ json: {} });
    const file = new URL('../../client/dist' + (path === '/' ? '/index.html' : path), import.meta.url);
    if (path === '/') {
      const html = await readFile(file, 'utf8');
      return route.fulfill({ contentType: 'text/html', body: html.replace('<head>', '<head><meta name="codette-mode" content="local">') });
    }
    return route.fulfill({ path: file.pathname });
  });
  let sendUpdate;
  await page.routeWebSocket('ws://localhost/ws*', socket => {
    const send = msg => socket.send(JSON.stringify({ jsonrpc: '2.0', ...msg }));
    socket.onMessage(raw => {
      const { id, method } = JSON.parse(raw);
      if (method === 'initialize') send({ id, result: { protocolVersion: 2, info: { name: 'test', version: '1' }, capabilities: { session: {} } } });
      if (method === 'session/resume') {
        send({ id, result: {} });
        sendUpdate = update => send({ method: 'session/update', params: { sessionId, update } });
        sendUpdate({ sessionUpdate: 'state_update', state: 'running' });
      }
    });
  });
  await page.goto('http://localhost/#token=test');
  await page.locator('button.session[title="sample"]').click();
  await expect.poll(() => !!sendUpdate).toBe(true);
  const write = text => sendUpdate({ sessionUpdate: 'agent_message', messageId: 'answer', content: [{ type: 'text', text }] });
  const start = 'Example\n\n```sourcefile\na.txt:1';
  write(start);
  await expect(page.locator('.prose')).toContainText('sourcefile…');
  assert.equal(reads, 0);
  const prefix = start + '\n```\n\n```htmlrender\n<input>\n```\n\n';
  write(prefix);
  await expect(page.locator('.sf-pre')).toContainText('example');
  await page.locator('.sf-toggle').click();
  const input = page.frameLocator('.prose iframe').locator('input');
  await input.fill('preserved');
  for (const tail of ['a', 'ab', 'abc']) {
    write(prefix + tail);
    await expect(page.locator('.prose p').last()).toHaveText(tail);
    await expect(input).toHaveValue('preserved');
    await expect(page.locator('.sf-toggle')).toHaveAttribute('title', 'Expand');
  }
  assert.equal(reads, 1);
  await expect(page.locator('.assistant .label')).toContainText('Codex');
  const terminalId = 'term';
  sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', name: 'exec_command', kind: 'execute',
    status: 'in_progress', rawInput: { command: 'printf test' }, content: [{ type: 'terminal', terminalId }] });
  await expect(page.locator('.tool .command')).toHaveText('printf test');
  sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tool',
    rawInput: { command: 'printf test', description: 'Print a test marker' } });
  await expect(page.locator('.tool .command')).toHaveText('Print a test marker');
  await expect(page.locator('.tool .badge')).toHaveText('⟳');
  await page.locator('.tool .header').click();
  await expect(page.locator('.tool .detail > pre')).toHaveText('printf test');
  sendUpdate({ sessionUpdate: 'terminal_output_chunk', terminalId, data: btoa('partial') });
  await expect(page.locator('.tool .result')).toHaveText('partial');
  sendUpdate({ sessionUpdate: 'terminal_update', terminalId, output: { data: btoa('test') }, exitStatus: { exitCode: 1 } });
  await expect(page.locator('.tool .result')).toHaveText('test');
  await expect(page.locator('.tool .badge')).toHaveText('✗ 1');
  sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'cancelled' });
  await expect(page.locator('.tool .badge')).toHaveText('⊘');
  assert.deepEqual(errors, []);
});
