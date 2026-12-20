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
