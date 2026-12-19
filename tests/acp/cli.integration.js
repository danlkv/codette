// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function terminal(t, home, args, mode = 'local') {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../../cli/index.js', import.meta.url)), ...args],
    {
      cwd: home,
      env: { HOME: home, CODETTE_MUX: mode, PATH: process.env.PATH },
    },
  );
  const exit = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text) => {
    output += text;
  });
  child.stderr.on('data', (text) => {
    output += text;
  });
  t.signal.addEventListener('abort', () => child.kill(), { once: true });
  return {
    send: (line) => child.stdin.write(line + '\n'),
    async wait(text) {
      while (!output.includes(text)) {
        if (child.stdout.readableEnded || child.exitCode !== null) {
          await exit;
          assert.fail('Missing ' + text + ' in ' + output);
        }
        await Promise.race([once(child.stdout, 'data'), exit]);
      }
    },
    async quit() {
      child.stdin.end('/quit\n');
      const [code] = await exit;
      assert.equal(code, 0, output);
      return output;
    },
  };
}

test(
  'two terminal processes share a permission and forms and survive a peer disconnect',
  { timeout: 10000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codette-cli-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const host = terminal(t, home, ['--agent', 'demo', '--listen', 'work']);
    await host.wait('Offline demo');
    host.send('ask');
    await host.wait('Permission 1');
    const peer = terminal(t, home, [], 'unix:work');
    await peer.wait('Permission 1');
    peer.send('/answer 1 1');
    await Promise.all([host.wait('Hello from Codette!'), peer.wait('Hello from Codette!')]);
    host.send('question');
    await Promise.all([host.wait('Question 2'), peer.wait('Question 2')]);
    peer.send('/answer 2 9');
    await peer.wait('Invalid answer');
    peer.send('/answer 2 2');
    await Promise.all([host.wait('Selected color: blue'), peer.wait('Selected color: blue')]);
    host.send('/answer 2 1');
    await host.wait('Use /pending to see valid choices.');
    host.send('question');
    await host.wait('Question 3');
    host.send('/answer 3 other forest green');
    await peer.wait('Selected color: forest green');
    await peer.quit();
    host.send('after disconnect');
    await host.wait('Echo: after disconnect');
    const output = await host.quit();
    assert.equal(output.match(/Hello from Codette!/g)?.length, 1);
  },
);
