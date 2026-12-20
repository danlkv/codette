// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { expect } from '@playwright/test';
import { CodetteClient } from '../../shared/acp/client.js';
import { webSocketStream } from '../../shared/acp/websocket.js';
import { encryptedStream } from '../../shared/acp/encrypted-stream.js';
import {
  deriveKey,
  deriveNonceKey,
  deriveAuthKey,
  hmacSign,
  decrypt,
  encryptDet,
  packParam,
} from '../../shared/crypto.js';
import { terminal } from './terminal.js';
import { relay } from './relay.js';

async function account(t, server, username) {
  const env = await server.enroll(username);
  const home = await mkdtemp(join(tmpdir(), 'cdt-account-'));
  const cwd = join(home, 'project');
  await mkdir(cwd);
  const host = terminal(t, home, ['--agent', 'demo'], cwd, env);
  t.after(async () => {
    try {
      await host.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  await host.wait('host connected to server');
  const credentials = [env.CODETTE_PASSWORD, username];
  const [key, nonceKey, authKey] = await Promise.all([
    deriveKey(...credentials),
    deriveNonceKey(...credentials),
    deriveAuthKey(...credentials),
  ]);
  async function auth(method, body) {
    const res = await fetch(server.base + '/api/auth/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  const { nonce } = await auth('challenge', { username });
  const { token } = await auth('verify', { username, nonce, response: await hmacSign(authKey, nonce) });
  const url = env.CODETTE_SERVER_URL + '/ws';
  async function connect() {
    const socket = new WebSocket(url, ['acp', 'codette.' + token]);
    t.after(() => socket.terminate());
    const wire = webSocketStream(socket);
    await once(socket, 'open');
    const client = new CodetteClient(await encryptedStream(wire, key, 'client'), {});
    await client.start();
    assert.equal(client.cwd, cwd);
    return client;
  }
  const get = (path, headers = {}) =>
    fetch(server.base + '/api/sessions' + path, {
      headers: { Authorization: 'Bearer ' + token, 'X-Codette-Protocol': 'acp', ...headers },
    });
  async function read(response) {
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.nonce && body.ciphertext);
    return JSON.parse(await decrypt(key, body.nonce, body.ciphertext));
  }
  async function pathQuery(path) {
    const enc = await encryptDet(key, nonceKey, 'path:' + path, JSON.stringify({ path }));
    return '?enc_path=' + packParam(enc.nonce, enc.ciphertext);
  }
  return { cwd, home, connect, get, read, pathQuery, url };
}

test(
  'R1: concurrent remote clients see only their subscriptions and their account',
  { timeout: 30000 },
  async (t) => {
    const server = await relay(t);
    const alice = await account(t, server, 'alice');
    const bob = await account(t, server, 'bob');
    const bad = new WebSocket(alice.url, ['acp', 'codette.invalid']);
    await assert.rejects(once(bad, 'open'), /401/);
    const [a, b, c] = await Promise.all([alice.connect(), alice.connect(), bob.connect()]);
    const [one, two, other] = await Promise.all([a.create(), b.create(), c.create()]);
    assert.notEqual(one.id, two.id);
    assert.equal(other.id, 'demo'); // intentionally collides with one Alice id
    const chats = [one, two, other];
    const texts = ['first', 'second', 'unrelated'];
    await Promise.all(chats.map((chat, i) => chat.prompt(texts[i])));
    for (const [i, chat] of chats.entries()) {
      assert.deepEqual(
        chat.transcript.get().map((m) => m.content[0].text),
        [texts[i], 'Echo: ' + texts[i]],
      );
    }
    // The first channel disappears while its session is waiting for an answer.
    const interrupted = assert.rejects(one.prompt('ask'));
    await expect.poll(() => a.pending.get().length).toBe(1);
    assert.deepEqual(b.pending.get(), []);
    assert.deepEqual(c.pending.get(), []);
    a.disconnect();
    await interrupted;
    // A join delivers only later updates; saved history provides the rest.
    const joined = await b.attach(one.id);
    assert.deepEqual(joined.transcript.get(), []);
    await expect.poll(() => b.pending.get().length).toBe(1);
    await joined.respond(b.pending.get()[0].id, 'no');
    await expect.poll(() => joined.transcript.get().at(-1)?.content[0].text).toBe('Greeting skipped.');
    await joined.prompt('continued');
    const fresh = await alice.connect();
    const resumed = await fresh.attach(one.id);
    assert.deepEqual(resumed.transcript.get(), []);
    assert.equal((await c.refresh()).length, 1);
    assert.equal((await fresh.refresh()).length, 2);
  },
);

test(
  'R2: authenticated archive, encrypted paths, cache validation and Git without an adapter',
  { timeout: 30000 },
  async (t) => {
    const server = await relay(t);
    const { cwd, home, get, read, pathQuery } = await account(t, server, 'alice');
    const id = '12345678-0000-1111-aaaa-123456789abc';
    const archive = join(home, 'projects', 'project');
    await mkdir(archive, { recursive: true });
    const line = (content) => JSON.stringify({ cwd, type: 'user', message: { content } });
    await writeFile(join(archive, id + '.jsonl'), [line('first'), line('second')].join('\n'));
    const list = await read(await get(''));
    assert.deepEqual(
      list.sessions.map((s) => s.id),
      [id],
    );
    assert.equal(list.agentRunning, false);
    const page = await read(await get('/' + id + '/history?offset=1&limit=1'));
    assert.deepEqual(page.lines, [line('second')]);
    const folder = 'nested 新',
      name = 'file name.txt';
    await mkdir(join(cwd, folder));
    const file = join(cwd, folder, name);
    await writeFile(file, 'one');
    const git = (...args) =>
      execFileSync('git', ['-C', cwd, ...args], { env: { HOME: home, PATH: process.env.PATH } });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'saved');
    const entries = await read(await get('/workspace/fs' + (await pathQuery(folder))));
    assert.equal(entries.entries[0].name, name);
    const query = await pathQuery(join(folder, name));
    const path = '/workspace/file' + query;
    const first = await get(path);
    const tag = first.headers.get('etag');
    assert.ok(tag);
    assert.equal((await read(first)).content, 'one');
    const headers = { 'If-None-Match': tag };
    const cached = await get(path, headers);
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');
    assert.equal((await get(path, { ...headers, Authorization: '' })).status, 401);
    await writeFile(file, 'two');
    assert.equal((await read(await get(path, headers))).content, 'two');
    const changes = await read(await get('/workspace/git/status'));
    assert.equal(changes.files[0].path, join(folder, name));
    const log = await read(await get('/workspace/git/log'));
    assert.equal(log.commits[0].subject, 'saved');
    assert.match((await read(await get('/workspace/git/file-diff' + query))).diff, /two/);
    assert.match((await read(await get('/workspace/git/diff?commit=' + log.commits[0].hash))).diff, /one/);
    assert.equal((await read(await get(''))).agentRunning, false);
    assert.doesNotMatch(decodeURIComponent(server.output.join('')), /nested|file name|新/);
  },
);
