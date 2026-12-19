// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';

const packages = new Map([
  ['claude', '@agentclientprotocol/claude-agent-acp'],
  ['codex', '@agentclientprotocol/codex-acp'],
]);

export function startAdapter(name, cwd, env = process.env) {
  const pkg = packages.get(name);
  if (!pkg) throw new Error('Choose --agent claude, codex or demo');
  let entry;
  try {
    entry = fileURLToPath(new URL('dist/index.js', import.meta.resolve(pkg + '/package.json')));
  } catch {
    throw new Error('Install the local agents with npm ci --prefix adapters');
  }
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { ...env, CLAUDE_AGENT_ACP_PROTOCOL: 'v2' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  child.on('error', (error) => child.stdout.destroy(error));
  return {
    stream: ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    async stop() {
      if (child.exitCode !== null || child.signalCode) return;
      child.kill();
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
