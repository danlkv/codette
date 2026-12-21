// SPDX-License-Identifier: Apache-2.0
import { existsSync } from 'node:fs';

// OpenCode PR 56849 stores all sessions together. Never expose the database
// as a session file (delete would unlink every conversation). Open only for
// the duration of a read, including while the CLI is writing its WAL.
function open(path) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') ?? {};
  if (!DatabaseSync) throw new Error('OpenCode history requires Node 22.13 or newer');
  return new DatabaseSync(path, { readOnly: true });
}

export function openCodeRecords(path, id) {
  if (!path || !existsSync(path)) return [];
  const db = open(path);
  try {
    // The database can exist before the first start finishes migrating it.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_v2'").get()) return [];
    return db.prepare(`
      SELECT s.id, s.directory AS cwd, s.time_updated AS ts, s.title,
        (SELECT count(*) FROM session_message m WHERE m.session_id=s.id
          AND m.type IN ('user','assistant')) AS msgCount
      FROM session_v2 s WHERE s.parent_id IS NULL AND s.time_archived IS NULL
      ${id ? 'AND s.id=?' : ''}
    `).all(...(id ? [id] : [])).map(row => ({ ...row, title: row.title || '', agentId: 'opencode' }));
  } finally {
    db.close();
  }
}

function text(value) {
  return typeof value === 'string' ? [{ type: 'text', text: value }] : [];
}

// Project only visible text and tools. Reasoning, provider context, file
// attachments and internal events stay on the host. Each SQLite row occupies
// one paging position even when it contains multiple ACP entries.
function entries({ id, type, data }, cwd) {
  const msg = JSON.parse(data);
  if (type === 'user') return [{ sessionUpdate: 'user_message', messageId: id, content: text(msg.text) }];
  const out = [];
  const message = { sessionUpdate: 'agent_message', messageId: id, content: [] };
  for (const part of msg.content ?? []) {
    if (part.type === 'text') {
      if (!message.content.length) out.push(message);
      message.content.push(...text(part.text));
    } else if (part.type === 'tool' && part.id && part.state) {
      const { input, status, content, metadata, error } = part.state;
      const shell = part.name === 'shell';
      out.push({
        sessionUpdate: 'tool_call_update', toolCallId: part.id, name: part.name,
        title: shell ? input?.command ?? part.name : part.name,
        status: status === 'error' ? 'failed' : status === 'completed' ? 'completed' : 'in_progress',
        rawInput: shell ? { ...input, cwd } : input,
        ...(shell && { kind: 'execute', rawOutput: { metadata: { exit: metadata?.exit } } }),
        content: error ? text(error.message) : (content ?? []).flatMap(c => c.type === 'text' ? text(c.text) : []),
      });
    }
  }
  return out;
}

export function openCodePage(path, record, offset, limit) {
  const db = open(path);
  try {
    db.exec('BEGIN');
    const query = `FROM session_message m JOIN session_v2 s ON s.id=m.session_id
      WHERE s.id=? AND s.directory=? AND s.parent_id IS NULL AND s.time_archived IS NULL
      AND m.type IN ('user','assistant')`;
    const { totalLines } = db.prepare('SELECT count(*) AS totalLines ' + query).get(record.id, record.cwd);
    const from = offset ?? Math.max(0, totalLines - (limit ?? totalLines));
    const rows = db.prepare('SELECT m.id, m.type, m.data ' + query + ' ORDER BY m.seq LIMIT ? OFFSET ?')
      .all(record.id, record.cwd, limit ?? totalLines, from);
    return { totalLines, lines: rows.map(row => JSON.stringify({ type: 'opencode', entries: entries(row, record.cwd) })) };
  } finally {
    db.close();
  }
}
