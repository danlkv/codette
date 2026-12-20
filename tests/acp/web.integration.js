// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { chromium } from 'playwright';
import { expect } from '@playwright/test';
import { terminal } from './terminal.js';
import { CodetteClient } from '../../shared/acp/client.js';
import { webSocketStream } from '../../shared/acp/websocket.js';
import { serveCodette } from '../../web/index.js';

const id = '12345678-0000-1111-aaaa-123456789abc';
const other = '22222222-0000-1111-aaaa-123456789abc';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'codette-web-'));
  const cwd = join(home, 'work');
  const archive = join(home, 'projects', 'work');
  await mkdir(archive, { recursive: true });
  await mkdir(cwd);
  const name = 'hello world 新.txt';
  const file = join(cwd, name);
  await writeFile(file, 'first version');
  await writeFile(join(home, 'private'), 'private');
  await symlink(join(home, 'private'), join(cwd, 'escape'));
  const record = (cwd, content) => JSON.stringify({ cwd, type: 'user', message: { content } });
  await writeFile(
    join(archive, id + '.jsonl'),
    [
      record(cwd, 'Saved example'),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'hidden' },
            { type: 'text', text: 'Saved answer' },
          ],
        },
      }),
    ].join('\n'),
  );
  await writeFile(join(archive, other + '.jsonl'), record(home, 'Other project'));
  const host = terminal(t, home, ['--local', '--web', '--agent', 'demo', '--port', '0'], cwd);
  t.after(async () => {
    try {
      await host.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  const out = await host.wait('Local web:');
  const url = new URL(out.match(/Local web: (\S+)/)[1]);
  const token = url.hash.slice('#token='.length);
  const origin = url.origin;
  const wsUrl = origin.replace('http:', 'ws:') + '/ws';
  const get = (path, headers) =>
    fetch(origin + '/api/sessions' + path, {
      headers: { Authorization: 'Bearer ' + token, ...headers },
    });
  return { home, cwd, url, token, origin, wsUrl, get, file, name };
}

test(
  'local reads enforce token, origin, session scope, real paths and cache validators',
  { timeout: 15000 },
  async (t) => {
    const { get, cwd, file, name, wsUrl, origin, token } = await fixture(t);
    assert.equal((await get('', { Authorization: '' })).status, 401);
    assert.equal((await get('', { Origin: 'https://example.org' })).status, 401);
    for (const [from, secret] of [
      [origin, 'wrong'],
      ['https://example.org', token],
      [undefined, token],
    ]) {
      const ws = new WebSocket(wsUrl, ['acp', 'codette.' + secret], { origin: from });
      await assert.rejects(once(ws, 'open'), /401/);
    }
    const listing = await (await get('')).json();
    assert.deepEqual(
      listing.sessions.map((s) => s.id),
      [id],
    );
    assert.equal(listing.hostCwd, cwd);
    const page = await (await get('/' + id + '/history?limit=1')).json();
    assert.equal(page.totalLines, 2);
    assert.equal(page.lines.length, 1);
    assert.match(page.lines[0], /Saved answer/);
    assert.doesNotMatch(page.lines[0], /hidden/);
    assert.equal((await get('/' + id + '/history?offset=-1')).status, 400);
    assert.equal((await get('/' + other + '/history')).status, 404);
    assert.equal((await get('/' + other + '/fs')).status, 404);
    for (const path of ['../private', 'escape', '/etc/hosts']) {
      assert.equal((await get('/workspace/file?path=' + encodeURIComponent(path))).status, 404);
    }
    const path = '/' + id + '/file?path=' + encodeURIComponent(name);
    const first = await get(path);
    assert.equal((await first.json()).content, 'first version');
    const conditional = { 'If-None-Match': first.headers.get('etag') };
    assert.equal((await get(path, conditional)).status, 304);
    assert.equal((await get(path, { ...conditional, Authorization: 'Bearer wrong' })).status, 401);
    const git = (...args) =>
      execFileSync('git', ['-C', cwd, ...args], { env: { HOME: cwd, PATH: process.env.PATH } });
    git('init', '-q');
    git('add', name);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'test');
    await writeFile(file, 'new version');
    assert.equal((await (await get(path, conditional)).json()).content, 'new version');
    const changes = await (await get('/workspace/git/status')).json();
    assert.ok(changes.files.some((f) => f.path === name && f.xy === ' M'));
    const log = await (await get('/workspace/git/log')).json();
    assert.equal(log.commits[0].subject, 'test');
    const diff = await (await get('/workspace/git/file-diff?path=' + encodeURIComponent(name))).json();
    assert.match(diff.diff, /new version/);
    assert.equal((await get('/workspace/git/diff?commit=' + log.commits[0].hash)).status, 200);
  },
);

test(
  'WebSocket starts the session, terminal answers and another web client resumes it',
  { timeout: 15000 },
  async (t) => {
    const { home, cwd, token, origin, wsUrl } = await fixture(t);
    async function joinWeb() {
      const ws = new WebSocket(wsUrl, ['acp', 'codette.' + token], { origin });
      await once(ws, 'open');
      assert.equal(ws.protocol, 'acp');
      const client = await new CodetteClient(webSocketStream(ws), { cwd }).start();
      const [session] = await client.refresh();
      // The first client creates the session. Later clients join it.
      return { client, handle: session ? await client.attach(session.sessionId) : await client.create() };
    }
    const first = await joinWeb();
    const question = first.handle.prompt('question');
    const chat = terminal(t, home, ['chat'], cwd);
    await chat.wait('Question 1');
    chat.send('/answer 1 2');
    await chat.wait('Selected color: blue');
    await question;
    first.client.disconnect();
    await chat.quit();
    const again = await joinWeb();
    assert.equal(again.handle.id, first.handle.id);
    assert.deepEqual(again.client.pending.get(), []);
    // A join delivers only later updates; saved history provides the rest.
    assert.deepEqual(again.handle.transcript.get(), []);
    again.client.disconnect();
  },
);

test(
  'the built app opens local history, reloads without a secret in the URL and reads files',
  { timeout: 20000 },
  async (t) => {
    const { url, name } = await fixture(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url.href);
    // The regular app opens the newest saved conversation.
    await expect(page.getByText('Saved answer')).toBeVisible();
    assert.doesNotMatch(new URL(page.url()).hash, /token/);
    await page.reload();
    await page.getByRole('button', { name: /Saved example/ }).click({ timeout: 4000 });
    await expect(page.getByText('Saved answer')).toBeVisible();
    if (!(await page.getByText(name).count())) await page.getByRole('button', { name: /Files/ }).click();
    await page.getByRole('button', { name, exact: true }).click({ timeout: 4000 });
    await expect(page.getByText('first version', { exact: false }).first()).toBeVisible();
    // Exercise the actual browser's Origin and subprotocol behavior separately
    // from the saved conversation view.
    const version = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket('ws://' + location.host + '/ws', [
            'acp',
            'codette.' + sessionStorage.getItem('codette.local'),
          ]);
          ws.onerror = () => reject(new Error('Upgrade failed'));
          ws.onopen = () =>
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: { protocolVersion: 2, info: { name: 'test', version: '1' }, capabilities: {} },
              }),
            );
          ws.onmessage = (event) => {
            ws.close();
            resolve(JSON.parse(event.data).result?.protocolVersion);
          };
        }),
    );
    assert.equal(version, 2);
    assert.deepEqual(errors, []);
  },
);

test('an imported listener closes only its own streams and forwards authenticated identity', async (t) => {
  const user = { account: 'test' };
  const web = await serveCodette({
    port: 0,
    authenticate: () => user,
    history: {
      list: (who) => {
        assert.equal(who, user);
        return { sessions: [] };
      },
    },
    connectAgent(who, ws) {
      assert.equal(who, user);
      ws.send('connected');
    },
  });
  t.after(() => web.close());
  const host = '127.0.0.1:' + web.address.port;
  assert.deepEqual(await (await fetch('http://' + host + '/api/sessions')).json(), { sessions: [] });
  const ws = new WebSocket('ws://' + host + '/ws');
  assert.equal((await once(ws, 'message'))[0].toString(), 'connected');
  const closed = once(ws, 'close');
  await web.close();
  await closed;
});

test(
  'local HTTP and ACP use the same per-chat directory, names and dashboard scope',
  { timeout: 15000 },
  async (t) => {
    const { home, cwd, origin, get, wsUrl, token } = await fixture(t);
    const child = join(cwd, 'child');
    await mkdir(child);
    await writeFile(join(child, 'file.txt'), 'in child');
    await symlink(home, join(cwd, 'outside'));
    const headers = { Authorization: 'Bearer ' + token };
    const ws = new WebSocket(wsUrl, ['acp', 'codette.' + token], { origin });
    t.after(() => ws.terminate());
    await once(ws, 'open');
    const client = await new CodetteClient(webSocketStream(ws), { cwd }).start();
    await assert.rejects(client.create({ cwd: join(cwd, 'outside') }), /unavailable/);
    const chat = await client.create({ cwd: child });
    const listed = (await (await get('')).json()).sessions.find((s) => s.id === chat.id);
    assert.equal(listed.cwd, child);
    assert.equal(listed.agentState, 'idle');
    assert.equal((await (await get('/' + chat.id + '/file?path=file.txt')).json()).content, 'in child');
    const dashboard = await fetch(origin + '/api/session_summaries?ids=' + id + ',' + other, { headers });
    const { activity, sessions } = await dashboard.json();
    assert.deepEqual(
      activity.map((s) => s.id),
      [id],
    );
    assert.deepEqual(
      sessions.map((s) => s.id),
      [id],
    );
    const url = origin + '/api/sessions/' + other;
    assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 404);
    assert.equal(
      (await fetch(url + '/name', { method: 'PUT', headers, body: JSON.stringify({ name: 'hidden' }) }))
        .status,
      404,
    );
    assert.equal((await fetch(origin + '/api/sessions/' + id, { method: 'DELETE' })).status, 401);
  },
);
