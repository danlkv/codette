// SPDX-License-Identifier: Apache-2.0
// npm run test:handoff — no developer credentials or paid model requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from '@playwright/test';
import { terminal } from './terminal.js';
import { relay, login } from './relay.js';
import { scriptedModel, scriptedCodex } from './adapters/scripted-model.js';

async function workspace(t, agent, setup, remote = false) {
  const home = await mkdtemp(join(tmpdir(), 'cdt-e2e-'));
  const cwd = join(home, 'work');
  await mkdir(cwd);
  let host, browser;
  t.after(async () => {
    try {
      await Promise.all([browser?.close(), host?.stop()]);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const server = remote ? await relay(t) : null;
  const env = { ...(await setup?.(home, cwd)), ...(await server?.enroll('handoff')) };
  const socket = ['--socket', 'work'];
  const startHost = () =>
    terminal(
      t,
      home,
      [...(remote ? [] : ['--local', '--web', '--port', '0']), '--agent', agent, ...socket],
      cwd,
      env,
    );
  host = startHost();
  browser = await chromium.launch();
  const output = await host.wait(remote ? 'host connected to server' : 'Local web:');
  const url = server?.base ?? output.match(/Local web: (\S+)/)[1];
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const visit = async (device) => (remote ? login(device, url, env) : device.goto(url));
  const phone = remote ? await browser.newPage() : null;
  phone?.on('pageerror', (error) => errors.push(error.message));
  async function restartLocal() {
    await host.stop();
    host = startHost();
    const output = await host.wait('Local web:');
    await page.goto(output.match(/Local web: (\S+)/)[1]);
  }
  return {
    page,
    phone,
    visit,
    restartLocal,
    url,
    cwd,
    chat: (...args) => terminal(t, home, ['chat', ...socket, ...args]),
  };
}

// Chromium exposes a cached 304 as a successful 200 to fetch(). Observe the
// wire status separately so a fresh download cannot pass as a cache hit.
async function fileReads(page) {
  const cdp = await page.context().newCDPSession(page);
  // ExtraInfo can arrive before the corresponding request event.
  const files = [];
  const statuses = new Map();
  cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (new URL(request.url).pathname.endsWith('/file')) files.push(requestId);
  });
  cdp.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
    statuses.set(requestId, statusCode);
  });
  await cdp.send('Network.enable');
  return () => files.map((id) => statuses.get(id));
}

async function preview(page, expected) {
  const explorer = page.locator('.file-explorer');
  if (!(await explorer.locator('.tree').count()))
    await explorer.getByRole('button', { name: /Files/ }).click();
  await explorer.getByRole('button', { name: 'handoff.txt', exact: true }).click();
  await expect(page.locator('.file-view .fv-body')).toHaveText(expected);
  await page.getByTitle('Close file view').click();
}

for (const remote of [false, true])
  test(
    (remote ? 'Encrypted relay' : 'Local') +
      ' — Claude asks in a terminal, the browser approves the edit and continues after reload',
    {
      timeout: 60000,
    },
    async (t) => {
      const results = [];
      const { page, phone, visit, cwd, chat } = await workspace(
        t,
        'claude',
        async (home, dir) => {
          const file = join(dir, 'handoff.txt');
          await writeFile(file, 'unselected\n');
          await writeFile(
            join(home, 'settings.json'),
            JSON.stringify({
              permissions: { defaultMode: 'default', ask: ['Edit'] },
            }),
          );
          return scriptedModel(t, (messages) => {
            const last = messages.at(-1).content;
            const result = Array.isArray(last) && last.find((block) => block.type === 'tool_result');
            if (result) results.push(result);
            const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
            if (result?.tool_use_id === 'toolu_color') return tool('toolu_read', 'Read', { file_path: file });
            if (result?.tool_use_id === 'toolu_read')
              return tool('toolu_edit', 'Edit', {
                file_path: file,
                old_string: 'unselected',
                new_string: 'blue',
              });
            if (result?.tool_use_id === 'toolu_edit') return { type: 'text', text: 'Saved the selection.' };
            if (JSON.stringify(last).includes('Confirm the selection')) {
              const priorEdit = messages.flatMap((m) => m.content).find((b) => b.id === 'toolu_edit');
              return { type: 'text', text: 'Still ' + priorEdit?.input.new_string + '.' };
            }
            return tool('toolu_color', 'AskUserQuestion', {
              questions: [
                {
                  question: 'Which color should I save?',
                  header: 'Color',
                  multiSelect: false,
                  options: [
                    { label: 'Blue', description: 'Ocean' },
                    { label: 'Red', description: 'Fire' },
                  ],
                },
              ],
            });
          });
        },
        remote,
      );

      const cli = chat();
      const banner = await cli.wait('/help');
      const id = banner.match(/ · session (\S+)/)[1];
      cli.send('Save my preferred color to handoff.txt');
      await cli.wait('Which color should I save?');

      await visit(page);
      await expect(page.locator('.session-row.active button.session')).toHaveAttribute('title', id);
      await page.getByRole('button', { name: /Blue/ }).click();
      await cli.wait('Permission 2 · Edit handoff.txt');
      const approve = page.locator('.perm').getByRole('button', { name: 'Yes', exact: true });
      await expect(approve).toBeVisible();
      const statuses = await fileReads(page);
      await preview(page, 'unselected');
      await preview(page, 'unselected');
      await expect.poll(statuses).toEqual([200, 304]);

      if (phone) {
        await visit(phone);
        await phone.locator('.perm').getByRole('button', { name: 'Yes', exact: true }).click();
        await expect(approve).toHaveCount(0);
      } else await approve.click();
      await cli.wait('Saved the selection.');
      await expect(page.getByText('Saved the selection.', { exact: true })).toBeVisible();
      assert.deepEqual(
        results.map((r) => r.tool_use_id),
        ['toolu_color', 'toolu_read', 'toolu_edit'],
      );
      assert.match(results[0].content, /Blue/);
      assert.equal(await readFile(join(cwd, 'handoff.txt'), 'utf8'), 'blue\n');
      await preview(page, 'blue');
      await expect.poll(statuses).toEqual([200, 304, 200]);

      // HTTP history can show the same text before ACP is ready. Wait until
      // the new connection has joined this session before continuing.
      const replay = remote
        ? page.waitForEvent('websocket')
        : page.waitForEvent('websocket').then((socket) =>
            socket.waitForEvent('framereceived', ({ payload }) => {
              const { params } = JSON.parse(payload);
              return params?.sessionId === id && params.update?.sessionUpdate === 'state_update';
            }),
          );
      await Promise.all([page.reload(), replay]);
      await expect(page.getByText('Saved the selection.', { exact: true })).toBeVisible();
      await cli.quit();
      await page.locator('textarea').fill('Confirm the selection');
      await page.getByRole('button', { name: /^send/ }).click();
      await expect(page.getByText('Still blue.', { exact: true })).toBeVisible();
      if (phone) {
        await expect(phone.getByText('Still blue.', { exact: true })).toBeVisible();
        await phone.reload();
        await expect(phone.getByText('Still blue.', { exact: true })).toBeVisible();
        await expect(phone.locator('.perm, .qblock .awaiting')).toHaveCount(0);
        await preview(phone, 'blue');
      }
      await expect(page.locator('.perm, .qblock .awaiting')).toHaveCount(0);
      await expect(page.locator('.session-row.active button.session')).toHaveAttribute('title', id);
      const rejoined = chat('--session', id);
      await rejoined.wait('Still blue.');
      const transcript = await rejoined.quit();
      assert.equal(transcript.match(/Saved the selection\./g)?.length, 1);
      assert.equal(transcript.match(/Still blue\./g)?.length, 1);
    },
  );

// Agent and model choices open from the model name in the drawer above the input.
async function openOptions(page) {
  await page.getByTitle('Token usage').click();
  await page.getByTitle('Choose agent and model').click();
}

test(
  'a dropped browser resumes both chats and retries only the refused join',
  {
    timeout: 30000,
  },
  async (t) => {
    const { page, url, chat } = await workspace(t, 'demo');
    const first = chat();
    await first.wait('/help');
    first.send('question');
    await first.wait('Which color');

    // Drop the real connection, then refuse one resume without touching the
    // other session. Record prompts to catch an accidental resend on reconnect.
    let drop;
    let refuse = false;
    const prompts = [];
    const resumes = [];
    await page.routeWebSocket(/\/ws$/, (socket) => {
      const server = socket.connectToServer();
      drop = () => Promise.all([socket.close(), server.close()]);
      socket.onMessage((frame) => {
        const { method, params, id } = JSON.parse(frame);
        if (method === 'session/prompt') prompts.push(params.sessionId);
        if (method === 'session/resume') {
          resumes.push(params.sessionId);
          if (refuse && params.sessionId === 'demo-2') {
            refuse = false;
            socket.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: { code: -32000, message: 'Join refused' },
              }),
            );
            return;
          }
        }
        server.send(frame);
      });
    });
    await page.goto(url);
    const blue = page.getByRole('button', { name: 'Blue' });
    await expect(blue).toBeVisible();
    await page.getByTitle('New session').click();
    await page.locator('.new-start').click();
    await page.locator('textarea').fill('ask');
    await page.getByRole('button', { name: /^send/ }).click();
    await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
    const second = chat('--session', 'demo-2');
    await second.wait('Permission 1');
    refuse = true;
    resumes.length = 0;
    await drop();
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible({ timeout: 10000 });
    assert.deepEqual(resumes.toSorted(), ['demo', 'demo-2']);

    // A different device decides while this view is offline. Retry must not
    // revive the approval or answer the other form. (The demo agent keeps no
    // saved history, so the reply sent while offline is not shown here.)
    second.send('/answer 1 2');
    await second.wait('Greeting skipped.');
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(page.locator('.perm')).toHaveCount(0);
    await page.locator('button.session[title="demo"]').click();
    await blue.click();
    await first.wait('Selected color: blue');
    await expect(page.getByText('Selected color: blue', { exact: true })).toBeVisible();
    assert.deepEqual(prompts, ['demo-2']);
    assert.deepEqual(resumes.slice(2), ['demo-2']);
    await Promise.all([first.quit(), second.quit()]);
  },
);

for (const remote of [false, true])
  test(
    (remote ? 'Relay' : 'Local') +
      ' — choose an agent and model, change models, stop, continue a saved chat and delete it',
    { timeout: 60000 },
    async (t) => {
      const requests = [];
      const { page, visit, cwd, phone, restartLocal } = await workspace(
        t,
        'claude',
        async (home, dir) => {
          await mkdir(join(dir, 'child'));
          return scriptedModel(t, (messages, request) => {
            requests.push(request);
            return {
              type: 'text',
              text: JSON.stringify(messages).includes('remember this') ? 'I remember.' : 'First reply.',
            };
          });
        },
        remote,
      );
      await visit(page);
      await page.getByTitle('New session').click();
      await page.locator('.new-input').fill(join(cwd, 'child'));
      await page.locator('.new-start').click();
      await openOptions(page);
      const agent = page.getByRole('combobox', { name: 'Agent', exact: true });
      const model = page.getByRole('combobox', { name: 'Model', exact: true });
      const load = page.getByRole('button', { name: 'Model ▾' });
      await agent.selectOption('codex');
      await load.click();
      await expect(model.locator('option').first()).toHaveAttribute('value', /.+/, { timeout: 12000 });
      const codexModels = await model.locator('option').evaluateAll((nodes) => nodes.map((n) => n.value));
      await agent.selectOption('claude');
      await load.click();
      await expect(model).toBeVisible({ timeout: 12000 });
      assert.ok(!codexModels.includes('haiku'));
      await model.selectOption('haiku');
      await expect(page.getByRole('combobox', { name: 'Effort' })).toBeVisible();
      await expect(page.locator('.session-row')).toHaveCount(0);
      const input = page.locator('textarea');
      await input.fill('start a conversation');
      await input.press('Enter');
      await expect(page.getByText('First reply.', { exact: true })).toBeVisible({ timeout: 12000 });
      await expect(page.locator('.session-row.active .cwd')).toHaveAttribute('title', join(cwd, 'child'));
      await expect(agent).toHaveCount(0);
      const id = await page.locator('.session-row.active button.session').getAttribute('title');
      assert.match(requests[0].model, /haiku/);
      await expect(model).toHaveValue('haiku');
      if (phone) {
        await visit(phone);
        await openOptions(phone);
        await expect(phone.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('haiku');
      }
      await model.selectOption('sonnet');
      await expect(model).toHaveValue('sonnet');
      if (phone)
        await expect(phone.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('sonnet');
      await input.fill('second message');
      await input.press('Enter');
      await expect(page.getByText('First reply.', { exact: true })).toHaveCount(2);
      assert.match(requests[1].model, /sonnet/);
      const menu = page.getByTitle('Session options');
      await menu.click();
      await page.locator('.menu-name').fill('Working in child');
      await page.locator('.menu-name').press('Enter');
      await expect(page.locator('.session-row .title')).toHaveText('Working in child');
      async function stop() {
        await menu.click();
        await page.getByRole('button', { name: /■ stop/ }).click();
        await expect(page.locator('.session-row .dot')).toHaveCount(0);
      }
      await stop();
      if (remote) await page.reload();
      else await restartLocal();
      await expect(page.locator('.session-row .title')).toHaveText('Working in child');
      await expect(page.locator('.session-row .dot')).toHaveCount(0);
      await expect(page.getByText('First reply.', { exact: true })).toHaveCount(2);
      await input.fill('remember this');
      await input.press('Enter');
      await expect(page.getByText('I remember.', { exact: true })).toBeVisible({ timeout: 12000 });
      assert.match(JSON.stringify(requests.at(-1).messages), /start a conversation/);
      await expect(page.locator('.session-row button.session')).toHaveAttribute('title', id);
      await stop();
      await menu.click();
      await page.getByRole('button', { name: /× delete/ }).click();
      await page.getByRole('button', { name: 'confirm?' }).click();
      await expect(page.locator('.session-row')).toHaveCount(0);
      await page.reload();
      await expect(page.getByText('Say something')).toBeVisible();
    },
  );

test(
  'a Codex selection reaches the real adapter and the terminal can join its chat',
  { timeout: 35000 },
  async (t) => {
    const requests = [];
    const { page, visit, chat } = await workspace(t, 'claude', (home) => scriptedCodex(t, home, requests));
    await visit(page);
    await openOptions(page);
    await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption('codex');
    await page.getByRole('button', { name: 'Model ▾' }).click();
    const model = page.getByRole('combobox', { name: 'Model', exact: true });
    await expect(model).toBeVisible({ timeout: 12000 });
    const selected = await model.locator('option').nth(1).getAttribute('value');
    await model.selectOption(selected);
    const input = page.locator('textarea');
    await input.fill('Test this provider');
    await input.press('Enter');
    const reply = page.getByText('Hello from the local provider.', { exact: true });
    await expect(reply).toBeVisible({ timeout: 15000 });
    const commentary = page.getByText('Printing a test marker.', { exact: true });
    await expect(commentary).toBeVisible();
    const marker = page.locator('.tool').filter({ hasText: 'printf marker' });
    await expect(marker.locator('.badge')).toHaveText('✓');
    await marker.locator('.header').click();
    await expect(marker).toContainText('Exit code 0');
    assert.equal(requests[0].model, selected);
    await expect(page.locator('.session-row.active .agent-name')).toHaveText('Codex');
    await expect(page.locator('.dot.ai')).toHaveAttribute('title', 'Codex');
    const id = await page.locator('.session-row.active button.session').getAttribute('title');
    // Joining delivers only later updates; earlier messages come from
    // Codex's saved thread, merged with the live ones by ID.
    const terminal = chat('--agent', 'codex', '--session', id);
    await terminal.wait('Hello from the local provider.');
    await terminal.quit();
    await page.reload();
    await expect(page.locator('.session-row.active button.session')).toHaveAttribute('title', id);
    await expect(reply).toHaveCount(1);
    await expect(commentary).toHaveCount(1);
    await expect(page.locator('.assistant').filter({ has: commentary }).locator('.label')).toContainText('Commentary');
    await expect(page.locator('.user-text')).toHaveText(['Test this provider']);
    await openOptions(page);
    await expect(model).toHaveValue(selected);
  },
);

for (const remote of [false, true])
  test((remote ? 'Relay' : 'Local') + ' — OpenCode shell permissions, terminal join and saved history', {
    skip: !process.env.CODETTE_OPENCODE_BIN, timeout: 60000,
  }, async t => {
    const { openCodeModel } = await import('./adapters/opencode-model.js');
    const { page, visit, chat, restartLocal } = await workspace(t, remote ? 'claude' : 'opencode',
      home => openCodeModel(t, home, process.env.CODETTE_OPENCODE_BIN), remote);
    await visit(page);
    if (remote) {
      await openOptions(page);
      await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption('opencode');
    }
    const input = page.locator('textarea');
    await input.fill('Print a marker');
    await input.press('Enter');
    await page.getByRole('button', { name: 'Allow once' }).click({ timeout: 15000 });
    const reply = page.locator('.assistant .prose').filter({ hasText: 'OpenCode test reply' });
    await expect(reply).toHaveCount(1, { timeout: 12000 });
    await expect(page.locator('.assistant .label')).toContainText('OpenCode');
    const id = await page.locator('.session-row.active button.session').getAttribute('title');
    const card = page.locator('.tool').filter({ hasText: 'Print marker' });
    await card.locator('.header').click();
    await expect(card.locator('.result')).toHaveText('oc_marker');
    await expect(card).toContainText('Exit code 0');
    const terminal = chat('--agent', 'opencode', '--session', id);
    await terminal.wait('OpenCode test reply');
    await terminal.quit();
    await page.reload();
    await expect(reply).toHaveCount(1);
    await expect(card).toHaveCount(1);
    if (!remote) {
      await restartLocal();
      await page.locator('button.session[title="' + id + '"]').click();
    }
    await expect(reply).toHaveCount(1);
    await card.locator('.header').click();
    await expect(card.locator('.result')).toHaveText('oc_marker');
    await expect(card).toContainText('Exit code 0');
    await input.fill('Continue');
    await input.press('Enter');
    await expect(reply).toHaveCount(2, { timeout: 15000 });
    await expect(page.locator('.user-text')).toHaveText(['Print a marker', 'Continue']);
    await expect(page.locator('.session-row.active button.session')).toHaveAttribute('title', id);
  });
