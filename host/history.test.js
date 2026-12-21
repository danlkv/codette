// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHistory } from './history.js';

const id = (n) => `0000000${n}-0000-0000-0000-000000000000`;
const done = (item) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item } });

test('Codex threads are listed and paged beside Claude sessions; child threads are not', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const day = join(home, 'codex', 'sessions', '2026', '01', '01');
  mkdirSync(day, { recursive: true });
  const thread = (n, meta, lines) =>
    writeFileSync(join(day, `rollout-2026-01-01T00-00-00-${id(n)}.jsonl`),
      [JSON.stringify({ type: 'session_meta', payload: { id: id(n), cwd: home, ...meta } }), ...lines].join('\n'));
  thread(1, {}, [
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer' } }),
    done({ type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'hello' }] }),
    done({ type: 'Reasoning', id: 'r' }),
    done({ type: 'AgentMessage', id: 'a', content: [{ type: 'Text', text: 'hi' }] }),
  ]);
  thread(2, { parent_thread_id: id(1) }, [done({ type: 'UserMessage', id: 'v', content: [] })]);
  const history = createHistory({ claudeDir: join(home, 'claude'), codexDir: join(home, 'codex') });

  assert.deepEqual(
    history.list().map(({ id, agentId, title, msgCount, cwd }) => ({ id, agentId, title, msgCount, cwd })),
    [{ id: id(1), agentId: 'codex', title: 'hello', msgCount: 2, cwd: home }],
  );
  const page = history.page({ sessionId: id(1), limit: 1 });
  assert.equal(page.totalLines, 2);
  assert.equal(JSON.parse(page.lines[0]).payload.item.id, 'a');
  assert.equal(history.page({ sessionId: id(2) }), null);
});

test('OpenCode reads scoped SQLite history by sequence, preserving ACP IDs and excluding reasoning', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { savedTranscript } = await import('../shared/acp/saved.js');
  const home = mkdtempSync(join(tmpdir(), 'oc-history-'));
  const root = join(home, 'work');
  mkdirSync(root);
  const file = join(home, 'oc.db');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE session_v2(id, directory, title, time_updated, parent_id, time_archived);
    CREATE TABLE session_message(id, session_id, seq, type, data);
  `);
  const session = db.prepare("INSERT INTO session_v2 VALUES (?, ?, 'Test', 1, ?, ?)");
  session.run('ses_main', root, null, null);
  session.run('ses_parent', home, null, null);
  session.run('ses_child', root, 'ses_main', null);
  session.run('ses_archived', root, null, 1);
  const message = db.prepare("INSERT INTO session_message VALUES (?, 'ses_main', ?, ?, ?)");
  message.run('a', 4, 'assistant', JSON.stringify({ content: [
    { type: 'reasoning', text: 'private' },
    { type: 'tool', name: 'shell', id: 'call', state: {
      status: 'completed', metadata: { exit: 1 }, input: { command: 'false' }, content: [],
    } },
    { type: 'text', text: 'Done' },
  ] }));
  message.run('u', 1, 'user', JSON.stringify({ text: 'Run' }));
  message.run('i', 5, 'idle', '{}');
  const history = createHistory({ root, openCodeDb: file, codexDir: null, claudeDir: home });
  assert.deepEqual(history.list().map(s => s.id), ['ses_main']);
  assert.equal(history.find('ses_main').file, undefined);
  assert.equal(history.page({ sessionId: 'ses_parent' }), null);
  const last = history.page({ sessionId: 'ses_main', limit: 1 });
  assert.equal(last.totalLines, 2);
  assert.equal(last.lines.join('').includes('private'), false);
  const [tool, reply] = savedTranscript(last.lines);
  assert.equal(tool.toolCallId, 'call');
  assert.equal(tool.rawOutput.metadata.exit, 1);
  assert.equal(reply.messageId, 'a');
  assert.deepEqual(reply.content, [{ type: 'text', text: 'Done' }]);
  const first = history.page({ sessionId: 'ses_main', offset: 0, limit: 1 });
  assert.equal(savedTranscript(first.lines)[0].messageId, 'u');
});
