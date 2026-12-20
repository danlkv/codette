// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

export function terminal(t, home, args, cwd = home, env = {}) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../../host/index.js', import.meta.url)), ...args],
    {
      cwd,
      env: {
        ...env,
        HOME: home,
        PATH: process.env.PATH,
        CLAUDE_CONFIG_DIR: home,
        XDG_CONFIG_HOME: home,
        CODEX_HOME: home,
      },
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
      return output;
    },
    async failed() {
      const [code] = await exit;
      assert.equal(code, 1, output);
      return output;
    },
    async stop() {
      child.kill('SIGTERM');
      const [code] = await exit;
      assert.equal(code, 0, output);
    },
    async quit() {
      child.stdin.end('/quit\n');
      const [code] = await exit;
      assert.equal(code, 0, output);
      return output;
    },
  };
}
