// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Shared test helpers (no tests here). Two families:
// - Claude JSONL line builders, per doc/claude-jsonl.md.
// - Item builders, per doc/dashboard.contract.md "Item", for harness-agnostic code.

// ---- Claude JSONL -------------------------------------------------------

const iso = (ms) => new Date(ms).toISOString();

function envelope({ t = 0, cwd = '/r', sidechain = false, ...rest } = {}) {
  return {
    parentUuid: null, isSidechain: sidechain, userType: 'external', entrypoint: 'cli',
    cwd, sessionId: 's', version: '0', gitBranch: 'b', uuid: 'u', timestamp: iso(t), ...rest,
  };
}

export const text = (t) => ({ type: 'text', text: t });
export const thinking = (t) => ({ type: 'thinking', thinking: t, signature: 'x' });
export const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
export const resultBlock = (id, content, isError = false) =>
  ({ type: 'tool_result', tool_use_id: id, content, is_error: isError });

/** user event; content is a string or a block array. */
export function user(content, { toolUseResult, ...o } = {}) {
  const ev = { type: 'user', ...envelope(o), message: { role: 'user', content } };
  if (toolUseResult !== undefined) ev.toolUseResult = toolUseResult;
  return JSON.stringify(ev);
}

export function assistant(blocks, o = {}) {
  return JSON.stringify({
    type: 'assistant', ...envelope(o), requestId: 'q',
    message: { id: 'm', model: 'x', type: 'message', role: 'assistant', content: blocks,
      stop_reason: null, stop_sequence: null },
  });
}

/** user event carrying one tool_result block. */
export const toolResult = (id, content, { isError = false, ...o } = {}) =>
  user([resultBlock(id, content, isError)], o);

export const aiTitle = (t) => JSON.stringify({ type: 'ai-title', aiTitle: t, sessionId: 's' });
export const customTitle = (t) => JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: 's' });

/** queue-operation event (no envelope beyond timestamp and sessionId). */
export const queueOp = (operation, content, { t = 0 } = {}) => JSON.stringify(
  { type: 'queue-operation', operation, timestamp: iso(t), sessionId: 's', content });

/** Joins lines into JSONL text (no trailing newline). */
export const jsonl = (...lines) => lines.join('\n');

// ---- Items ---------------------------------------------------------------

/**
 * Numbers items: source.line = index + 1. Default timestamp = 1000 * line,
 * default cwd '/r'. Explicit fields win.
 */
export function items(...specs) {
  return specs.map((s, i) => ({
    timestamp: 1000 * (i + 1), cwd: '/r', sidechain: false, meta: false,
    ...s,
    source: { line: i + 1, raw: '' },
  }));
}

export const prompt = (t, o = {}) =>
  ({ kind: 'message', role: 'user', text: t, reasoning: false, ...o });

export const reply = (t, o = {}) =>
  ({ kind: 'message', role: 'assistant', text: t, reasoning: false, ...o });

/** tool_call with a given op. Name 'T' is deliberately not a harness tool name. */
export const call = (callId, op, o = {}) =>
  ({ kind: 'tool_call', callId, name: 'T', input: {}, op, ...o });

export const sh = (callId, command, o = {}) =>
  call(callId, { type: 'shell', command, background: false }, o);

export const bg = (callId, command, o = {}) =>
  call(callId, { type: 'shell', command, background: true }, o);

export const file = (callId, path, operation, o = {}) =>
  call(callId, { type: 'file', path, operation }, o);

export const task = (callId, kind, label, o = {}) =>
  call(callId, { type: 'task', kind, label }, o);

export const stop = (callId, taskId, o = {}) =>
  call(callId, { type: 'stop_task', taskId }, o);

export const result = (callId, output = '', o = {}) => ({
  kind: 'tool_result', callId, output, isError: false, extra: null,
  taskId: null, changedFiles: null, ...o,
});

export const notification = (taskId, status, o = {}) => prompt(
  `<task-notification><task-id>${taskId}</task-id><status>${status}</status></task-notification>`,
  { meta: true, notification: { taskId, status }, ...o },
);

export const other = (type, o = {}) => ({ kind: 'other', type, ...o });
