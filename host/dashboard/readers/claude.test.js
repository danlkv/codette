// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Claude reader: session JSONL text -> Item[] (doc/dashboard.contract.md "Readers",
// doc/dashboard.spec.md "Filter practices" event table, doc/claude-jsonl.md).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import claude from './claude.js';
import { readers } from './index.js';
import {
  user, assistant, toolResult, aiTitle, jsonl, text, thinking, toolUse, queueOp, customTitle,
} from '../helpers.test.js';

const read = (...lines) => claude.read(jsonl(...lines));
const one = (...lines) => {
  const got = read(...lines);
  assert.equal(got.length, 1, JSON.stringify(got));
  return got[0];
};
/** op of the single tool_call produced by one tool_use block. */
const opOf = (name, input) => one(assistant([toolUse('c', name, input)])).op;

test('readers index exposes the claude reader', () => {
  assert.equal(claude.harness, 'claude');
  assert.equal(readers.claude, claude);
});

// ---- event -> item rows ----

test('user string content -> user message', () => {
  const it = one(user('a'));
  assert.equal(it.kind, 'message');
  assert.equal(it.role, 'user');
  assert.equal(it.text, 'a');
  assert.equal(it.reasoning, false);
  assert.equal(it.meta, false);
});

test('user text block -> user message', () => {
  const it = one(user([text('a')]));
  assert.equal(it.kind, 'message');
  assert.equal(it.role, 'user');
  assert.equal(it.text, 'a');
});

test('user tool_result block -> tool_result with call id, output, error flag, extra', () => {
  const it = one(toolResult('c', 'x', { isError: true, toolUseResult: { stdout: 'x' } }));
  assert.equal(it.kind, 'tool_result');
  assert.equal(it.callId, 'c');
  assert.equal(it.output, 'x');
  assert.equal(it.isError, true);
  assert.deepEqual(it.extra, { stdout: 'x' });
});

test('tool_result without toolUseResult has extra null, isError false', () => {
  const it = one(toolResult('c', 'x'));
  assert.equal(it.isError, false);
  assert.equal(it.extra, null);
});

test('tool_result content as text blocks is joined with newline', () => {
  const it = one(user([{ type: 'tool_result', tool_use_id: 'c', content: [text('a'), text('b')], is_error: false }]));
  assert.equal(it.output, 'a\nb');
});

test('assistant text block -> assistant message, not reasoning', () => {
  const it = one(assistant([text('a')]));
  assert.equal(it.kind, 'message');
  assert.equal(it.role, 'assistant');
  assert.equal(it.text, 'a');
  assert.equal(it.reasoning, false);
});

test('assistant thinking block -> assistant message marked reasoning', () => {
  const it = one(assistant([thinking('a')]));
  assert.equal(it.kind, 'message');
  assert.equal(it.role, 'assistant');
  assert.equal(it.text, 'a');
  assert.equal(it.reasoning, true);
});

test('assistant tool_use block -> tool_call with call id, name, input', () => {
  const it = one(assistant([toolUse('c', 'Z', { k: 1 })]));
  assert.equal(it.kind, 'tool_call');
  assert.equal(it.callId, 'c');
  assert.equal(it.name, 'Z');
  assert.deepEqual(it.input, { k: 1 });
});

test('other block type in user or assistant event -> other with block type', () => {
  assert.deepEqual(
    [one(user([{ type: 'image' }])), one(assistant([{ type: 'image' }]))].map((i) => [i.kind, i.type]),
    [['other', 'image'], ['other', 'image']],
  );
});

test('non-message event types -> other with event type', () => {
  const types = ['queue-operation', 'attachment', 'last-prompt', 'progress', 'zz'];
  for (const type of types) {
    const it = one(JSON.stringify({ type, timestamp: new Date(0).toISOString() }));
    assert.equal(it.kind, 'other', type);
    assert.equal(it.type, type);
  }
});

test('ai-title -> other with type ai-title and text', () => {
  const it = one(aiTitle('a'));
  assert.equal(it.kind, 'other');
  assert.equal(it.type, 'ai-title');
  assert.equal(it.text, 'a');
});

test('custom-title -> other with type custom-title and text', () => {
  const it = one(customTitle('a'));
  assert.equal(it.kind, 'other');
  assert.equal(it.type, 'custom-title');
  assert.equal(it.text, 'a');
});

test('several blocks in one event give several items in block order, same source', () => {
  const line = assistant([thinking('a'), text('b'), toolUse('c', 'Z', {})]);
  const got = read(line);
  assert.deepEqual(got.map((i) => i.kind), ['message', 'message', 'tool_call']);
  assert.deepEqual(got.slice(0, 2).map((i) => i.reasoning), [true, false]);
  for (const i of got) assert.deepEqual(i.source, { line: 1, raw: line });
});

// ---- common fields ----

test('source is 1-based line number and raw line text', () => {
  const a = user('a'), b = user('b');
  const got = read(a, b);
  assert.deepEqual(got.map((i) => i.source), [{ line: 1, raw: a }, { line: 2, raw: b }]);
});

test('timestamp is epoch ms and cwd comes from the envelope', () => {
  const it = one(user('a', { t: 1000, cwd: '/x' }));
  assert.equal(it.timestamp, 1000);
  assert.equal(it.cwd, '/x');
});

test('event without timestamp or cwd gives nulls', () => {
  const it = one(aiTitle('a'));
  assert.equal(it.timestamp, null);
  assert.equal(it.cwd, null);
});

test('sidechain follows isSidechain', () => {
  assert.equal(one(user('a', { sidechain: true })).sidechain, true);
  assert.equal(one(user('a')).sidechain, false);
});

// ---- meta and notifications ----

test('user message with isMeta is meta', () => {
  assert.equal(one(user('a', { isMeta: true })).meta, true);
});

test('user message starting with < is meta', () => {
  assert.equal(one(user('<x>a</x>')).meta, true);
  assert.equal(one(user('a<')).meta, false);
});

test('task notification -> meta user message with notification taskId and status', () => {
  const it = one(user('<task-notification><task-id>t</task-id><status>s</status></task-notification>'));
  assert.equal(it.kind, 'message');
  assert.equal(it.meta, true);
  assert.deepEqual(it.notification, { taskId: 't', status: 's' });
});

test('isMeta sets meta on every item kind', () => {
  const m = { isMeta: true };
  const got = [
    one(assistant([text('a')], m)),
    one(assistant([toolUse('c', 'Z', {})], m)),
    one(toolResult('c', 'x', m)),
    one(user([{ type: 'image' }], m)),
    one(JSON.stringify({ type: 'attachment', isMeta: true })),
  ];
  for (const it of got) assert.equal(it.meta, true, it.kind);
});

test('without isMeta, non-user-message items are not meta', () => {
  const got = [
    one(assistant([toolUse('c', 'Z', {})])),
    one(toolResult('c', '<x>')),
    one(JSON.stringify({ type: 'attachment' })),
  ];
  for (const it of got) assert.equal(it.meta, false, it.kind);
});

test('< prefix and notification rules do not apply to assistant messages', () => {
  assert.equal(one(assistant([text('<x>')])).meta, false);
  const it = one(assistant([text('<task-notification><task-id>t</task-id><status>s</status></task-notification>')]));
  assert.equal(it.meta, false);
  assert.ok(!it.notification);
});

const notif = (inner) => one(user(`<task-notification><task-id>t</task-id>${inner}</task-notification>`));

test('notification without <status> but <event> starting [Monitor expired -> status expired', () => {
  assert.deepEqual(notif('<event>[Monitor expired x]</event>').notification, { taskId: 't', status: 'expired' });
});

test('notification without <status> and other <event> text -> no status', () => {
  const it = notif('<event>x [Monitor expired</event>');
  assert.equal(it.meta, true);
  assert.ok(!it.notification?.status);
});

test('notification <status> takes precedence over a Monitor-expired <event>', () => {
  assert.equal(notif('<status>s</status><event>[Monitor expired x]</event>').notification.status, 's');
});

const NT = '<task-notification><task-id>t</task-id><status>s</status></task-notification>';

test('queued notification (enqueue) -> other queue-operation item with notification', () => {
  const it = one(queueOp('enqueue', NT));
  assert.equal(it.kind, 'other');
  assert.equal(it.type, 'queue-operation');
  assert.deepEqual(it.notification, { taskId: 't', status: 's' });
});

test('queued Monitor-expired notification gets status expired', () => {
  const it = one(queueOp('enqueue',
    '<task-notification><task-id>t</task-id><event>[Monitor expired x]</event></task-notification>'));
  assert.deepEqual(it.notification, { taskId: 't', status: 'expired' });
});

test('queue-operation without notification field: other operation or other content', () => {
  for (const line of [queueOp('remove', NT), queueOp('dequeue', NT), queueOp('enqueue', 'x'), queueOp('enqueue', ' ' + NT)]) {
    const it = one(line);
    assert.equal(it.type, 'queue-operation');
    assert.ok(!it.notification, line);
  }
});

// ---- invalid input ----

test('invalid JSON line -> other invalid; later lines still read', () => {
  const got = read('{', user('a'));
  assert.equal(got.length, 2);
  assert.equal(got[0].kind, 'other');
  assert.equal(got[0].type, 'invalid');
  assert.deepEqual(got[0].source, { line: 1, raw: '{' });
  assert.equal(got[1].text, 'a');
  assert.equal(got[1].source.line, 2);
});

test('blank lines are skipped; other lines keep their file line numbers', () => {
  const got = claude.read(['', user('a'), '', user('b'), ''].join('\n'));
  assert.deepEqual(got.map((i) => [i.kind, i.source.line]), [['message', 2], ['message', 4]]);
});

test('trailing newline gives no extra item', () => {
  assert.equal(claude.read(user('a') + '\n').length, 1);
});

test('read never throws on odd but valid JSON', () => {
  for (const line of ['null', '1', '[]', '{}', '{"type":"user"}', '{"type":"assistant","message":{}}']) {
    assert.ok(Array.isArray(claude.read(line)), line);
  }
});

// ---- op mapping ----

test('Bash -> shell op; run_in_background -> background', () => {
  assert.deepEqual(opOf('Bash', { command: 'x' }), { type: 'shell', command: 'x', background: false });
  assert.deepEqual(opOf('Bash', { command: 'x', run_in_background: true }),
    { type: 'shell', command: 'x', background: true });
});

test('Read / Edit / Write -> file op with path as given and operation', () => {
  assert.deepEqual(opOf('Read', { file_path: 'f' }), { type: 'file', path: 'f', operation: 'read' });
  assert.deepEqual(opOf('Edit', { file_path: 'f', old_string: 'a', new_string: 'b' }),
    { type: 'file', path: 'f', operation: 'update' });
  assert.deepEqual(opOf('Write', { file_path: 'f', content: 'a' }),
    { type: 'file', path: 'f', operation: 'write' });
});

test('MultiEdit and NotebookEdit -> file op update', () => {
  for (const name of ['MultiEdit', 'NotebookEdit']) {
    const op = opOf(name, { file_path: 'f', notebook_path: 'f' });
    assert.equal(op.type, 'file', name);
    assert.equal(op.operation, 'update', name);
  }
});

test('Agent / Task -> task subagent; Monitor -> task watch; label = description', () => {
  assert.deepEqual(opOf('Agent', { description: 'd' }), { type: 'task', kind: 'subagent', label: 'd' });
  assert.deepEqual(opOf('Task', { description: 'd' }), { type: 'task', kind: 'subagent', label: 'd' });
  assert.deepEqual(opOf('Monitor', { description: 'd' }), { type: 'task', kind: 'watch', label: 'd' });
});

test('TaskStop -> stop_task with task_id', () => {
  assert.deepEqual(opOf('TaskStop', { task_id: 't' }), { type: 'stop_task', taskId: 't' });
});

test('any other tool -> none', () => {
  assert.equal(opOf('Grep', { pattern: 'p' }).type, 'none');
  assert.equal(opOf('Z', {}).type, 'none');
});

// ---- tool_result taskId and changedFiles ----

test('taskId is extracted from each Claude output form of a background-starting call', () => {
  const cases = [['x (task a)', 'a'], ['x with ID: b', 'b'], ['x agentId: c', 'c']];
  for (const [output, id] of cases) {
    const got = read(
      assistant([toolUse('k', 'Bash', { command: 'x', run_in_background: true })]),
      toolResult('k', output),
    );
    assert.equal(got[1].taskId, id, output);
  }
});

test('taskId is null when the output has no id form', () => {
  const got = read(
    assistant([toolUse('k', 'Bash', { command: 'x', run_in_background: true })]),
    toolResult('k', 'x'),
  );
  assert.equal(got[1].taskId, null);
});

test('taskId is null when toolUseResult.status is completed (finished in foreground)', () => {
  const got = read(
    assistant([toolUse('k', 'Agent', { description: 'd' })]),
    toolResult('k', 'x agentId: a', { toolUseResult: { status: 'completed' } }),
  );
  assert.equal(got[1].taskId, null);
});

test('taskId is kept when toolUseResult.status is not completed', () => {
  const got = read(
    assistant([toolUse('k', 'Agent', { description: 'd' })]),
    toolResult('k', 'x agentId: a', { toolUseResult: { status: 'x' } }),
  );
  assert.equal(got[1].taskId, 'a');
});

test('changedFiles from toolUseResult.bashEditDiff.files[].filePath, else null', () => {
  const diff = { bashEditDiff: { files: [{ filePath: '/r/f' }, { filePath: '/r/g' }] } };
  assert.deepEqual(one(toolResult('c', '', { toolUseResult: diff })).changedFiles, ['/r/f', '/r/g']);
  assert.equal(one(toolResult('c', '', { toolUseResult: { stdout: '' } })).changedFiles, null);
  assert.equal(one(toolResult('c', '')).changedFiles, null);
});
