// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Claude reader tables: spec "Filter practices" event -> item table; contract
// "Item" common-field table and "op on tool calls" table. One test per table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readers } from './index.js';
import { user, assistant, toolResult, aiTitle, customTitle, text, thinking, toolUse } from '../helpers.test.js';

const claude = readers.claude;
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const ev = (type) => JSON.stringify({ type, timestamp: new Date(0).toISOString() });

test('table: event -> item', () => {
  const rows = [
    // [line, expected items (listed fields only)]
    [user('a'), [{ kind: 'message', role: 'user', text: 'a' }]],
    [user([text('a')]), [{ kind: 'message', role: 'user', text: 'a' }]],
    [toolResult('c', 'x', { isError: true, toolUseResult: { k: 1 } }),
      [{ kind: 'tool_result', callId: 'c', output: 'x', isError: true, extra: { k: 1 } }]],
    [assistant([text('a')]), [{ kind: 'message', role: 'assistant', text: 'a', reasoning: false }]],
    [assistant([thinking('a')]), [{ kind: 'message', role: 'assistant', text: 'a', reasoning: true }]],
    [assistant([toolUse('c', 'Z', { k: 1 })]), [{ kind: 'tool_call', callId: 'c', name: 'Z', input: { k: 1 } }]],
    [user([{ type: 'image' }]), [{ kind: 'other', type: 'image' }]],
    [assistant([{ type: 'image' }]), [{ kind: 'other', type: 'image' }]],
    ...['queue-operation', 'attachment', 'last-prompt', 'progress', 'zz'].map((t) => [ev(t), [{ kind: 'other', type: t }]]),
    [aiTitle('a'), [{ kind: 'other', type: 'ai-title', text: 'a' }]],
    [customTitle('a'), [{ kind: 'other', type: 'custom-title', text: 'a' }]],
    [assistant([thinking('a'), text('b'), toolUse('c', 'Z', {})]),
      [{ kind: 'message', reasoning: true }, { kind: 'message', reasoning: false }, { kind: 'tool_call' }]],
  ];
  for (const [line, want] of rows) {
    const got = claude.read(line);
    assert.deepEqual(got.map((it, i) => pick(it, Object.keys(want[i] ?? {}))), want, line);
  }
});

test('table: Item common fields', () => {
  const lines = [user('a', { t: 1000, cwd: '/r', sidechain: true }), assistant([text('a')]), toolResult('c', 'x'),
    assistant([toolUse('c', 'Z', {})]), aiTitle('a'), '{'].join('\n');
  const isNum = (v) => typeof v === 'number';
  const rows = [
    // [field, check]
    ['kind', (v) => ['message', 'tool_call', 'tool_result', 'other'].includes(v)],
    ['timestamp', (v) => v === null || isNum(v)],
    ['cwd', (v) => v === null || typeof v === 'string'],
    ['sidechain', (v) => typeof v === 'boolean'],
    ['meta', (v) => typeof v === 'boolean'],
    ['source', (v, i) => isNum(v.line) && v.raw === lines.split('\n')[v.line - 1] && i >= 0],
  ];
  const items = claude.read(lines);
  assert.equal(items.length, 6);
  for (const [field, ok] of rows) items.forEach((it, i) => assert.ok(ok(it[field], i), `${field} of item ${i}`));
  assert.deepEqual(pick(items[0], ['timestamp', 'cwd', 'sidechain']), { timestamp: 1000, cwd: '/r', sidechain: true });
  assert.deepEqual(pick(items[4], ['timestamp', 'cwd']), { timestamp: null, cwd: null });
  assert.equal(items[5].type, 'invalid');
});

test('table: op on tool calls', () => {
  const rows = [
    // [tool name, input, op]
    ['Bash', { command: 'x' }, { type: 'shell', command: 'x', background: false }],
    ['Bash', { command: 'x', run_in_background: true }, { type: 'shell', command: 'x', background: true }],
    ['Read', { file_path: 'f' }, { type: 'file', path: 'f', operation: 'read' }],
    ['Edit', { file_path: 'f' }, { type: 'file', path: 'f', operation: 'update' }],
    ['MultiEdit', { file_path: 'f' }, { type: 'file', path: 'f', operation: 'update' }],
    ['NotebookEdit', { notebook_path: 'f' }, { type: 'file', path: 'f', operation: 'update' }],
    ['Write', { file_path: 'f' }, { type: 'file', path: 'f', operation: 'write' }],
    ['Agent', { description: 'd' }, { type: 'task', kind: 'subagent', label: 'd' }],
    ['Task', { description: 'd' }, { type: 'task', kind: 'subagent', label: 'd' }],
    ['Monitor', { description: 'd' }, { type: 'task', kind: 'watch', label: 'd' }],
    ['TaskStop', { task_id: 't' }, { type: 'stop_task', taskId: 't' }],
    ['Grep', { pattern: 'p' }, { type: 'none' }],
  ];
  for (const [name, input, op] of rows) {
    const [it] = claude.read(assistant([toolUse('c', name, input)]));
    assert.deepEqual(it.op, op, name);
  }
});
