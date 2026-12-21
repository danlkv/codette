// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';
import { hasOpenCode, openCodePaths } from './opencode.js';

const packages = new Map([
  ['claude', '@agentclientprotocol/claude-agent-acp'],
  ['codex', '@agentclientprotocol/codex-acp'],
]);

function command(name, env) {
  if (name === 'opencode') {
    if (!hasOpenCode(env)) throw new Error('Run adapters/install-opencode.sh to install OpenCode ACP v2');
    const { bin, db } = openCodePaths(env);
    mkdirSync(dirname(db), { recursive: true, mode: 0o700 });
    return [bin, ['acp'], { ...env, CODETTE_OPENCODE_DB: db, OPENCODE_DB: db, OPENCODE_EXPERIMENTAL_ACP_V2: '1' }];
  }
  const pkg = packages.get(name);
  if (!pkg) throw new Error('Choose --agent claude, codex, opencode or demo');
  let entry;
  try {
    entry = fileURLToPath(new URL('dist/index.js', import.meta.resolve(pkg + '/package.json')));
  } catch {
    throw new Error('Install the local agents with npm ci --prefix adapters');
  }
  return [process.execPath, [entry], { ...env, CLAUDE_AGENT_ACP_PROTOCOL: 'v2' }];
}

export function startAdapter(name, cwd, env = process.env) {
  const [bin, args, childEnv] = command(name, env);
  const child = spawn(bin, args, {
    cwd,
    env: childEnv,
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
