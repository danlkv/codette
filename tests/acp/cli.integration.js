// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readdir, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminal } from './terminal.js';

test(
  'two terminal processes share a permission and forms and survive a peer disconnect',
  { timeout: 10000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codette-cli-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const name = ['--socket', 'work'];
    const server = terminal(t, home, ['--local', '--agent', 'demo', ...name]);
    await server.wait('Local chat ready');
    const first = terminal(t, home, ['chat', ...name]);
    await first.wait('Offline demo');
    first.send('ask');
    await first.wait('Permission 1');
    const peer = terminal(t, home, ['chat', ...name], tmpdir());
    await peer.wait('Permission 1');
    peer.send('/answer 1 1');
    await Promise.all([first.wait('Hello from Codette!'), peer.wait('Hello from Codette!')]);
    first.send('question');
    await Promise.all([first.wait('Question 2'), peer.wait('Question 2')]);
    peer.send('/answer 2 9');
    await peer.wait('Invalid answer');
    peer.send('/answer 2 2');
    await Promise.all([first.wait('Selected color: blue'), peer.wait('Selected color: blue')]);
    first.send('/answer 2 1');
    await first.wait('Use /pending to see valid choices.');
    first.send('question');
    await first.wait('Question 3');
    first.send('/answer 3 other forest green');
    await peer.wait('Selected color: forest green');
    await peer.quit();
    first.send('after disconnect');
    await first.wait('Echo: after disconnect');
    const output = await first.quit();
    assert.equal(output.match(/Hello from Codette!/g)?.length, 1);
    await server.stop();
    assert.deepEqual(await readdir(join(home, '.codette-sockets')), []);
  },
);

test('workspace socket keeps a pending question when all chats quit', { timeout: 12000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codette-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  await mkdir(cwd);
  await symlink(cwd, join(home, 'link'));
  const args = ['--local', '--agent', 'demo'];
  const server = terminal(t, home, args, cwd);
  await server.wait('Local chat ready');
  const duplicate = terminal(t, home, args, cwd);
  assert.match(await duplicate.failed(), /already in use/);
  const other = terminal(t, home, ['chat']);
  assert.match(await other.failed(), /No host/);
  const a = terminal(t, home, ['chat'], join(home, 'link'));
  await a.wait('Offline demo');
  a.send('question');
  await a.wait('Question 1');
  await a.quit();
  const b = terminal(t, home, ['chat'], cwd);
  await b.wait('Question 1');
  b.send('/answer 1 2');
  await b.wait('Selected color: blue');
  await b.quit();
  // A terminal that joins later sees no earlier messages, only open requests.
  const c = terminal(t, home, ['chat'], cwd);
  await c.wait('/help');
  c.send('/pending');
  await c.wait('No pending requests.');
  await c.quit();
  await server.stop();
  assert.deepEqual((await readdir(home)).sort(), ['.codette-sockets', 'link', 'project']);
});

test('a host keeps an ordinary file at its socket path', { timeout: 8000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codette-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, '.codette-sockets', 'work.sock');
  await mkdir(join(home, '.codette-sockets'), { mode: 0o700 });
  await writeFile(file, 'keep');
  const server = terminal(t, home, ['--local', '--agent', 'demo', '--socket', 'work']);
  assert.match(await server.failed(), /already in use/);
  assert.equal(await readFile(file, 'utf8'), 'keep');
});
