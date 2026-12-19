// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAdapter } from '../../../adapters/index.js';

// Never discover a developer's credentials, projects, hooks or MCP servers.
export async function isolatedAdapter(t, name) {
  const cwd = await mkdtemp(join(tmpdir(), 'codette-acp-'));
  const adapter = startAdapter(name, cwd, {
    PATH: process.env.PATH,
    HOME: cwd,
    CODEX_HOME: cwd,
    XDG_CONFIG_HOME: cwd,
    CLAUDE_CONFIG_DIR: cwd,
  });
  t.after(async () => {
    await adapter.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  return { cwd, stream: adapter.stream };
}
