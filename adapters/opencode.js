// SPDX-License-Identifier: Apache-2.0
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function openCodePaths(env = process.env) {
  const base = join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'codette-agents');
  return {
    bin: resolve(env.CODETTE_OPENCODE_BIN || join(base, 'opencode-acp-v2', 'current', 'opencode')),
    db: resolve(env.CODETTE_OPENCODE_DB || join(base, 'opencode.db')),
  };
}

export function hasOpenCode(env) {
  const { bin } = openCodePaths(env);
  try {
    accessSync(bin, constants.X_OK);
    return statSync(bin).isFile();
  } catch {
    return false;
  }
}
