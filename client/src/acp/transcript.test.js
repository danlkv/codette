// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toChatMessages, requestKey, formQuestions, formContent } from './transcript.js';
import { mergeById as merge } from './transcript.js';

const text = (t) => [{ type: 'text', text: t }];
const user = (id, t) => ({ sessionUpdate: 'user_message', messageId: id, content: text(t) });
const reply = (id, ...parts) => ({
  sessionUpdate: 'agent_message',
  messageId: id,
  content: parts.flatMap(text),
});
const tool = (id, fields) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, ...fields });

test('messages keep transcript order and join text blocks', () => {
  const out = toChatMessages([user('1', 'hi'), reply('2', 'a', 'b')]);
  assert.deepEqual(
    out.map((m) => [m.role, m.text]),
    [
      ['user', 'hi'],
      ['assistant', 'ab'],
    ],
  );
});

test('only the last assistant message streams, and only while running', () => {
  const items = [reply('1', 'a'), user('2', 'b'), reply('3', 'c')];
  assert.deepEqual(
    toChatMessages(items, [], { running: true }).map((m) => !!m.streaming),
    [false, false, true],
  );
  assert.ok(toChatMessages(items).every((m) => !m.streaming));
});

test('a tool call maps its name, input, status and text output', () => {
  const [running] = toChatMessages([
    tool('t', { name: 'Bash', title: 'ls', rawInput: { command: 'ls' }, status: 'in_progress' }),
  ]);
  assert.equal(running.role, 'tool');
  assert.equal(running.name, 'Bash');
  assert.equal(running.summary, 'ls');
  assert.deepEqual(running.input, { command: 'ls' });
  assert.equal(running.running, true);

  const [done] = toChatMessages([
    tool('t', {
      title: 'Run',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    }),
  ]);
  assert.equal(done.name, 'Run');
  assert.equal(done.running, false);
  assert.equal(done.result.text, 'ok');
});

test('thoughts are hidden', () => {
  const thought = { sessionUpdate: 'agent_thought', messageId: '1', content: text('hmm') };
  assert.deepEqual(toChatMessages([thought]), []);
});

const permission = (id, toolCallId, extra = {}) => ({
  id,
  method: 'session/request_permission',
  title: 'Allow?',
  subject: toolCallId && { type: 'tool_call', toolCall: { toolCallId, name: 'Bash', rawInput: { command: 'ls' } } },
  options: [
    { optionId: 'yes', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'no', kind: 'reject_once', name: 'Deny' },
  ],
  ...extra,
});

test('a permission merges into the message of its tool call', () => {
  const out = toChatMessages([tool('a', { name: 'Bash', status: 'pending' }), reply('1', 'x')], [permission(1, 'a')]);
  assert.equal(out.length, 2);
  assert.equal(out[0].toolUseId, requestKey({ id: 1 }));
  assert.equal(out[0].resolved, false);
  assert.deepEqual(out[0].options.map((o) => o.optionId), ['yes', 'no']);
});

test('a merged permission shows input that only its subject carries', () => {
  const [out] = toChatMessages([tool('a', { name: 'Bash', status: 'pending' })], [permission(1, 'a')]);
  assert.deepEqual(out.input, { command: 'ls' });
  assert.equal(out.summary, 'ls');
});

test('a permission without a known tool call goes last and shows its subject', () => {
  const out = toChatMessages([reply('1', 'x')], [permission(1, 'gone'), permission(2, null)]);
  assert.deepEqual(out.map((m) => m.kind ?? m.role), ['assistant', 'permission', 'permission']);
  assert.equal(out[1].name, 'Bash');
  assert.equal(out[1].summary, 'ls');
  assert.equal(out[2].name, 'Allow?');
});

const question = {
  id: 3,
  method: 'elicitation/create',
  mode: 'form',
  toolCallId: 'q',
  message: 'Pick a color',
  requestedSchema: {
    type: 'object',
    properties: {
      question_0: { type: 'string', title: 'Color', oneOf: [{ const: 'r', title: 'Red' }, { const: 'b', title: 'Blue' }] },
      question_0_custom: { type: 'string', title: 'Other' },
    },
  },
};

test('a question form renders as the question of its tool call', () => {
  const ask = tool('q', { name: 'AskUserQuestion', status: 'pending', rawInput: { questions: [] } });
  const [message] = toChatMessages([ask], [question]);
  assert.equal(message.kind, 'question');
  assert.equal(message.toolUseId, requestKey(question));
  assert.deepEqual(message.questions[0].options.map((o) => o.label), ['Red', 'Blue']);
  assert.equal(message.questions[0].question, 'Pick a color');
});

test('question answers become form content, free text goes to the custom field', () => {
  assert.deepEqual(formContent(question, { 'Pick a color': 'Blue' }), { question_0: 'b' });
  assert.deepEqual(formContent(question, { 'Pick a color': 'green' }), { question_0_custom: 'green' });
  assert.deepEqual(formContent(question, {}), {});
});

test('any other form is rendered as a generic form', () => {
  const form = { ...question, requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } };
  assert.equal(formQuestions(form), null);
  assert.equal(toChatMessages([], [form])[0].kind, 'form');
});

test('special tools render like Claude history', () => {
  const [todo, plan] = toChatMessages([
    tool('t', { name: 'TodoWrite', rawInput: { todos: [{ content: 'a' }] } }),
    tool('p', { name: 'ExitPlanMode', status: 'completed' }),
  ]);
  assert.equal(todo.kind, 'todo');
  assert.equal(todo.todos.length, 1);
  assert.equal(plan.kind, 'plan');
  assert.equal(plan.resolved, true);
});

test('formContent keeps every option of a multi-select question', () => {
  const request = {
    message: 'Pick',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: { type: 'array', description: 'Colors?', items: { anyOf: [{ const: 'r', title: 'Red' }, { const: 'g', title: 'Green' }] } },
        question_0_custom: { type: 'string' },
      },
    },
  };
  assert.deepEqual(formContent(request, { 'Colors?': ['Red', 'Green', 'Teal'] }), {
    question_0: ['r', 'g'],
    question_0_custom: 'Teal',
  });
});

test('mergeById keeps saved order, replaces by ID and appends live-only messages', () => {
  const saved = [{ key: 'msg:a', text: 'a' }, { text: 'note' }, { key: 'tool:t', text: 't0' }];
  const live = [{ id: 'tool:t', text: 't1' }, { id: 'msg:b', text: 'b' }];
  assert.deepEqual(merge(saved, live).map((m) => m.text), ['a', 'note', 't1', 'b']);
  assert.deepEqual(merge([], live), live);
  assert.deepEqual(merge(saved, []), saved);
});

test('a request for a tool call outside the live transcript replaces its saved message', () => {
  const live = toChatMessages([], [permission(1, 'a')]);
  const saved = [{ key: 'tool:a', role: 'tool', name: 'Bash' }, { key: 'msg:x', text: 'after' }];
  const out = merge(saved, live);
  assert.equal(out.length, 2);
  assert.equal(out[0].toolUseId, requestKey({ id: 1 }));
});
