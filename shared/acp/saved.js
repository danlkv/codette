// SPDX-License-Identifier: Apache-2.0
import { codexTranscript, isSavedItem } from './codex-history.js';

// Claude history uses its own parser. Other agents share the live renderer.
export function savedTranscript(lines) {
  const entries = [];
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (isSavedItem(record)) return codexTranscript(lines);
    if (record?.type === 'opencode' && Array.isArray(record.entries)) entries.push(...record.entries);
  }
  return entries.length ? entries : null;
}
