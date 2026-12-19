// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// tasks filter: background tasks started by task ops or background shell ops, ended by
// stop_task ops or notifications (doc/dashboard.contract.md "Filters").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import tasks from './tasks.js';
import claude from '../readers/claude.js';
import {
  items, sh, bg, task, stop, result, notification, prompt,
  jsonl, assistant, toolUse, toolResult, user, queueOp, other,
} from '../helpers.test.js';

const analyze = (xs) => tasks.analyze(xs, { home: '/h' });
/** Start sequence at lines 1-2 (timestamps 1000, 2000). */
const started = (startCall) => [startCall, result('c', 'x', { taskId: 'a' })];

for (const [kind, label, startCall] of [
  ['subagent', 'd', task('c', 'subagent', 'd')],
  ['watch', 'd', task('c', 'watch', 'd')],
  ['bash', 'x', bg('c', 'x')],
]) {
  test(`${kind} task started and not ended`, () => {
    const got = analyze(items(...started(startCall)));
    assert.equal(got.length, 1);
    const f = got[0];
    assert.equal(f.taskId, 'a');
    assert.equal(f.kind, kind);
    assert.equal(f.label, label);
    assert.equal(f.startedAt, 1000);
    assert.equal(f.timestamp, 1000);
    assert.equal(f.line, 1);
    assert.equal(f.endedAt, null);
    assert.equal(f.endReason, null);
  });
}

test('no task without a taskId in the result', () => {
  assert.deepEqual(analyze(items(task('c', 'subagent', 'd'), result('c', 'x'))), []);
  assert.deepEqual(analyze(items(bg('c', 'x'), result('c', 'x'))), []);
});

test('no task without a result', () => {
  assert.deepEqual(analyze(items(task('c', 'subagent', 'd'))), []);
});

test('foreground shell is not a task', () => {
  assert.deepEqual(analyze(items(sh('c', 'x'), result('c', 'x', { taskId: 'a' }))), []);
});

test('result taskId for another call does not start a task', () => {
  assert.deepEqual(analyze(items(task('c', 'subagent', 'd'), result('z', 'x', { taskId: 'a' }))), []);
});

test('stop_task for the id ends it: stopped, at the stop call time', () => {
  const [f] = analyze(items(...started(bg('c', 'x')), stop('s', 'a')));
  assert.equal(f.endedAt, 3000);
  assert.equal(f.endReason, 'stopped');
});

test('notification for the id ends it with its status', () => {
  const [f] = analyze(items(...started(task('c', 'subagent', 'd')), notification('a', 'completed')));
  assert.equal(f.endedAt, 3000);
  assert.equal(f.endReason, 'completed');
});

test('stop or notification for another id does not end it', () => {
  const got = analyze(items(...started(bg('c', 'x')), stop('s', 'z'), notification('z', 'completed')));
  assert.equal(got.length, 1);
  assert.equal(got[0].endedAt, null);
  assert.equal(got[0].endReason, null);
});

test('notification for an unknown id creates no task', () => {
  assert.deepEqual(analyze(items(prompt('a'), notification('z', 'completed'))), []);
});

// Notification with and without <status>, read from JSONL so the reader's shape is used.
const viaReader = (notificationText) => analyze(claude.read(jsonl(
  assistant([toolUse('c', 'Agent', { description: 'd' })], { t: 1000 }),
  toolResult('c', 'x agentId: a', { t: 2000 }),
  user(notificationText, { t: 3000 }),
)));

test('notification with <status> read from JSONL ends the task', () => {
  const [f] = viaReader('<task-notification><task-id>a</task-id><status>s</status></task-notification>');
  assert.equal(f.endedAt, 3000);
  assert.equal(f.endReason, 's');
});

test('notification without <status> ends nothing', () => {
  const [f] = viaReader('<task-notification><task-id>a</task-id></task-notification>');
  assert.equal(f.endedAt, null);
  assert.equal(f.endReason, null);
});

const N = (inner) => `<task-notification><task-id>a</task-id>${inner}</task-notification>`;

test('Monitor-expired event without <status> ends the task as expired', () => {
  const [f] = viaReader(N('<event>[Monitor expired x]</event>'));
  assert.equal(f.endedAt, 3000);
  assert.equal(f.endReason, 'expired');
});

test('other event text without <status> ends nothing', () => {
  const [f] = viaReader(N('<event>x [Monitor expired</event>'));
  assert.equal(f.endedAt, null);
  assert.equal(f.endReason, null);
});

test('<status> takes precedence over a Monitor-expired event', () => {
  const [f] = viaReader(N('<status>s</status><event>[Monitor expired x]</event>'));
  assert.equal(f.endReason, 's');
});

test('notification on an other item ends the task', () => {
  const [f] = analyze(items(...started(bg('c', 'x')),
    other('queue-operation', { notification: { taskId: 'a', status: 's' } })));
  assert.equal(f.endedAt, 3000);
  assert.equal(f.endReason, 's');
});

test('queued notification read from JSONL ends the task', () => {
  const [f] = analyze(claude.read(jsonl(
    assistant([toolUse('c', 'Agent', { description: 'd' })], { t: 1000 }),
    toolResult('c', 'x agentId: a', { t: 2000 }),
    queueOp('enqueue', N('<status>s</status>'), { t: 3000 }),
  )));
  assert.equal(f.endedAt, 3000);
  assert.equal(f.endReason, 's');
});

test('queue-operation remove with a notification ends nothing', () => {
  const [f] = analyze(claude.read(jsonl(
    assistant([toolUse('c', 'Agent', { description: 'd' })], { t: 1000 }),
    toolResult('c', 'x agentId: a', { t: 2000 }),
    queueOp('remove', N('<status>s</status>'), { t: 3000 }),
  )));
  assert.equal(f.endedAt, null);
});

test('two tasks are tracked separately', () => {
  const got = analyze(items(
    bg('c', 'x'), result('c', '', { taskId: 'a' }),
    task('d', 'subagent', 'e'), result('d', '', { taskId: 'b' }),
    stop('s', 'b'),
  ));
  const byId = Object.fromEntries(got.map((f) => [f.taskId, f]));
  assert.deepEqual(Object.keys(byId).sort(), ['a', 'b']);
  assert.equal(byId.a.endReason, null);
  assert.equal(byId.b.endReason, 'stopped');
});
