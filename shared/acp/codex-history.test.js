// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexTranscript } from './codex-history.js';

const done = (item) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item } });

test('saved items become transcript entries with the IDs the live stream uses', () => {
  const lines = [
    JSON.stringify({ type: 'session_meta', payload: { id: 't' } }),
    done({ type: 'UserMessage', id: 'u', client_id: 'p', content: [{ type: 'text', text: 'hi' }] }),
    done({ type: 'Reasoning', id: 'r' }),
    done({ type: 'CommandExecution', id: 'c', command: ['/bin/sh', '-lc', 'false'], exit_code: 1, aggregated_output: 'x' }),
    done({ type: 'AgentMessage', id: 'a', content: [{ type: 'Text', text: 'ok' }] }),
    'not json',
  ];
  const items = codexTranscript(lines);
  assert.deepEqual(
    items.map((i) => [i.sessionUpdate, i.messageId ?? i.toolCallId]),
    [['user_message', 'p'], ['tool_call_update', 'c'], ['agent_message', 'a']],
  );
  assert.equal(items[1].rawInput.command, 'false');
  assert.equal(items[1].status, 'failed');
  assert.deepEqual(items[2].content, [{ type: 'text', text: 'ok' }]);
});

test('a user message typed outside an ACP client keeps its item ID', () => {
  const [item] = codexTranscript([done({ type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'hi' }] })]);
  assert.equal(item.messageId, 'u');
});
