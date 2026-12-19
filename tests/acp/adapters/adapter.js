// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';

// Never discover a developer's credentials, projects, hooks or MCP servers.
export async function isolatedAdapter(t, name) {
  const cwd = await mkdtemp(join(tmpdir(), 'codette-acp-'));
  const pkg =
    name === 'claude' ? '@agentclientprotocol/claude-agent-acp' : '@agentclientprotocol/codex-acp';
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('dist/index.js', import.meta.resolve(pkg + '/package.json')))],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        CODEX_HOME: cwd,
        XDG_CONFIG_HOME: cwd,
        CLAUDE_CONFIG_DIR: cwd,
        CLAUDE_AGENT_ACP_PROTOCOL: 'v2',
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  return { cwd, stream: ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)) };
}
