// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stripThinking(lines) {
  return lines.map((line) => {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return line;
    }
    if (ev?.type !== 'assistant' || !Array.isArray(ev.message?.content)) return line;
    const filtered = ev.message.content.filter((b) => b?.type !== 'thinking');
    if (filtered.length === ev.message.content.length) return line;
    return JSON.stringify({ ...ev, message: { ...ev.message, content: filtered } });
  });
}

// The relay host sees the account's archive. A local listener only sees the
// chosen workspace. Neither reading the index nor paging starts an adapter.
export function createHistory({
  root,
  loadNames = () => ({}),
  stateFor = () => null,
  claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
} = {}) {
  const projects = join(claudeDir, 'projects');
  const cache = new Map();

  function entries(dir) {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  function* records(wanted) {
    for (const project of entries(projects)) {
      if (!project.isDirectory()) continue;
      const dir = join(projects, project.name);
      for (const entry of entries(dir)) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const id = entry.name.slice(0, -6);
        if (!sessionIdPattern.test(id) || (wanted && id !== wanted)) continue;
        const file = join(dir, entry.name);
        try {
          const { mtimeMs: ts, size } = statSync(file);
          let record = cache.get(file);
          if (!record || record.ts !== ts || record.size !== size) {
            let title = '',
              msgCount = 0,
              cwd = null;
            for (const line of readFileSync(file, 'utf8').split('\n')) {
              let ev;
              try {
                ev = JSON.parse(line);
              } catch {
                continue;
              }
              if (!cwd && typeof ev?.cwd === 'string') cwd = ev.cwd;
              if (
                ev?.type === 'user' &&
                typeof ev.message?.content === 'string' &&
                ev.message.content.trim()
              ) {
                if (!title) title = ev.message.content.slice(0, 80);
                msgCount++;
              } else if (ev?.type === 'assistant' && ev.message?.stop_reason) msgCount++;
            }
            record = { file, size, id, title, ts, msgCount, cwd };
            cache.set(file, record);
          }
          if (root && (!record.cwd || realpathSync(record.cwd) !== root)) continue;
          yield record;
        } catch {
          /* A session may be deleted while the archive is open. */
        }
      }
    }
  }

  function find(id) {
    if (typeof id !== 'string' || !sessionIdPattern.test(id)) return null;
    return records(id).next().value ?? null;
  }

  function list() {
    const names = loadNames();
    return Array.from(records(), ({ id, title, ts, msgCount, cwd }) => ({
      id,
      agentId: 'claude',
      title,
      ts,
      agentState: stateFor(id),
      msgCount,
      cwd,
      ...(names[id] && { name: names[id] }),
    })).sort((a, b) => b.ts - a.ts);
  }

  function page({ sessionId, limit, offset }) {
    const record = find(sessionId);
    if (!record) return null;
    const raw = readFileSync(record.file, 'utf8').split('\n').filter(Boolean);
    const from = offset ?? Math.max(0, raw.length - (limit ?? raw.length));
    const lines = raw.slice(from, limit == null ? undefined : from + limit);
    return { lines: stripThinking(lines), totalLines: raw.length };
  }

  return { list, page, find };
}
