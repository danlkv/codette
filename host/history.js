// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inside } from './workspace.js';
import { isSavedItem } from '../shared/acp/codex-history.js';
import { openCodePaths } from '../adapters/opencode.js';
import { openCodePage, openCodeRecords } from './opencode-history.js';

const openCodeId = /^ses_[a-zA-Z0-9_-]+$/;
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

// The account list includes all projects. A private link can restrict it to
// the launch directory and its descendants. Neither reading the index nor paging starts an adapter.
export function createHistory({
  root,
  loadNames = () => ({}),
  stateFor = () => null,
  claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  openCodeDb = openCodePaths().db,
  codexDir = process.env.CODEX_HOME || join(homedir(), '.codex'),
} = {}) {
  const projects = join(claudeDir, 'projects');
  const cache = new Map();
  let lastOpenCodeError;

  function entries(dir) {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  function* claudeRecords(wanted) {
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
            record = { file, size, id, agentId: 'claude', title, ts, msgCount, cwd };
            cache.set(file, record);
          }
          yield record;
        } catch {
          /* A session may be deleted while listing. */
        }
      }
    }
  }

  // Codex threads live in sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl.
  // Threads with a parent (reviews, subagents) are not conversations.
  function* codexRecords(wanted) {
    if (!codexDir) return;
    const days = join(codexDir, 'sessions');
    for (const year of entries(days)) {
      for (const month of entries(join(days, year.name))) {
        for (const day of entries(join(days, year.name, month.name))) {
          const dir = join(days, year.name, month.name, day.name);
          for (const entry of entries(dir)) {
            const id = entry.name.match(/^rollout-.*-([0-9a-f-]{36})\.jsonl$/i)?.[1];
            if (!entry.isFile() || !id || !sessionIdPattern.test(id) || (wanted && id !== wanted)) continue;
            const file = join(dir, entry.name);
            try {
              const { mtimeMs: ts, size } = statSync(file);
              let record = cache.get(file);
              if (!record || record.ts !== ts || record.size !== size) {
                let title = '',
                  msgCount = 0,
                  cwd = null,
                  child = false;
                for (const line of readFileSync(file, 'utf8').split('\n')) {
                  let ev;
                  try {
                    ev = JSON.parse(line);
                  } catch {
                    continue;
                  }
                  if (ev?.type === 'session_meta') {
                    cwd = ev.payload?.cwd ?? cwd;
                    child = !!ev.payload?.parent_thread_id;
                  } else if (isSavedItem(ev)) {
                    const item = ev.payload.item;
                    if (item.type === 'UserMessage' && !title)
                      title = (item.content ?? []).map((c) => c.text ?? '').join('').slice(0, 80);
                    if (item.type === 'UserMessage' || item.type === 'AgentMessage') msgCount++;
                  }
                }
                record = { file, size, id, agentId: 'codex', title, ts, msgCount, cwd, child, codex: true };
                cache.set(file, record);
              }
              if (!record.child) yield record;
            } catch {
              /* A session may be deleted while listing. */
            }
          }
        }
      }
    }
  }

  function* records(wanted) {
    const files = wanted && openCodeId.test(wanted) ? [] : [...claudeRecords(wanted), ...codexRecords(wanted)];
    // An unreadable optional database must not hide the other agents' chats.
    let sessions = [];
    if (!wanted || openCodeId.test(wanted)) {
      try {
        sessions = openCodeRecords(openCodeDb, wanted);
        lastOpenCodeError = undefined;
      } catch (error) {
        if (wanted) throw error;
        if (lastOpenCodeError !== error.message) console.warn('OpenCode history unavailable:', error.message);
        lastOpenCodeError = error.message;
      }
    }
    for (const record of [...files, ...sessions]) {
      try {
        if (root && (!record.cwd || !inside(root, realpathSync(record.cwd)))) continue;
      } catch {
        continue;
      }
      yield record;
    }
  }

  function find(id) {
    if (typeof id !== 'string' || (!sessionIdPattern.test(id) && !openCodeId.test(id))) return null;
    return records(id).next().value ?? null;
  }

  function list(names = loadNames()) {
    return Array.from(records(), ({ id, agentId, title, ts, msgCount, cwd }) => ({
      id,
      agentId,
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
    if (record.agentId === 'opencode') return openCodePage(openCodeDb, record, offset, limit);
    let raw = readFileSync(record.file, 'utf8').split('\n').filter(Boolean);
    // A Codex file is mostly model context; send only the finished items.
    if (record.codex) raw = raw.filter((line) => {
      try {
        return isSavedItem(JSON.parse(line));
      } catch {
        return false;
      }
    });
    const from = offset ?? Math.max(0, raw.length - (limit ?? raw.length));
    const lines = raw.slice(from, limit == null ? undefined : from + limit);
    return { lines: record.codex ? lines : stripThinking(lines), totalLines: raw.length };
  }

  return { list, page, find };
}
