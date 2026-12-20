// SPDX-License-Identifier: Apache-2.0
import { shellFields } from './terminal-events.js';
import { toolSummary } from '../utils/tools.js';
import { choices } from '../../../shared/acp/form.js';

const RESULT_CAP = 2000;

function textOf(blocks) {
  return (blocks ?? [])
    .map((b) => (b?.type === 'content' ? b.content : b))
    .filter((b) => b?.type === 'text')
    .map((b) => b.text)
    .join('');
}

// The message key the chat components use to answer a pending request.
export const requestKey = (request) => 'req:' + request.id;

// Claude's AskUserQuestion arrives as a form with fields question_<n> and an
// optional free-text question_<n>_custom. Returns the questions in the shape
// QuestionBlock renders, or null for any other form.
export function formQuestions(request) {
  const properties = request.requestedSchema?.properties ?? {};
  const keys = Object.keys(properties);
  if (!keys.length) return null;
  const questions = [];
  for (const key of keys) {
    if (/^question_\d+_custom$/.test(key)) continue;
    const field = properties[key];
    const options = /^question_\d+$/.test(key) && choices(field);
    if (!options) return null;
    questions.push({
      key,
      question: field.description ?? request.message,
      header: field.title,
      multiSelect: field.type === 'array',
      options: options.map((o) => ({ label: o.title ?? String(o.const), description: o.description, value: o.const })),
    });
  }
  return questions;
}

// Turns QuestionBlock selections ({ question text: label or labels, where an
// unknown label is free text }) into form content. A multi-select question
// keeps every selected option.
export function formContent(request, selections) {
  const content = {};
  const properties = request.requestedSchema?.properties ?? {};
  for (const q of formQuestions(request) ?? []) {
    const picked = [].concat(selections[q.question] ?? []).filter((a) => a !== '');
    const values = [];
    const custom = [];
    for (const label of picked) {
      const option = q.options.find((o) => o.label === label);
      if (option) values.push(option.value);
      else custom.push(label);
    }
    if (values.length) content[q.key] = q.multiSelect ? values : values[0];
    if (custom.length && properties[q.key + '_custom']) content[q.key + '_custom'] = custom.join(', ');
  }
  return content;
}

function toolMessage(item, terminals) {
  const name = item.name ?? item.title ?? 'tool';
  const output = textOf(item.content);
  const base = {
    id: 'tool:' + item.toolCallId,
    role: 'tool',
    toolId: item.toolCallId,
    name,
    input: item.rawInput,
    running: item.status === 'pending' || item.status === 'in_progress',
    result: output
      ? {
          text: output.length > RESULT_CAP ? output.slice(0, RESULT_CAP) + '\n…' : output,
          total: output.length,
          capped: output.length > RESULT_CAP,
        }
      : null,
  };
  const done = item.status === 'completed' || item.status === 'failed';
  // The same special tools as the Claude history parser.
  if (name === 'AskUserQuestion')
    return { ...base, kind: 'question', questions: item.rawInput?.questions ?? [], resolved: done,
      decision: item.status === 'failed' ? 'denied' : 'allowed' };
  if (name === 'TodoWrite') return { ...base, kind: 'todo', todos: item.rawInput?.todos ?? [] };
  if (name === 'ExitPlanMode')
    return { ...base, kind: 'plan', resolved: done, decision: item.status === 'failed' ? 'denied' : 'allowed' };
  return {
    ...base,
    kind: 'regular',
    ...shellFields(item, terminals),
    summary: (item.name && toolSummary(item.name, item.rawInput)) || (item.name ? item.title : ''),
  };
}

// Fields that make a message answer a pending request. The chat components
// call onRespond(toolUseId, …) with toolUseId = requestKey(request).
function pendingFields(request) {
  const toolUseId = requestKey(request);
  if (request.method === 'elicitation/create') {
    const questions = formQuestions(request);
    return questions
      ? { kind: 'question', toolUseId, questions, resolved: false }
      : { kind: 'form', toolUseId, request, resolved: false };
  }
  return {
    toolUseId,
    options: request.options ?? [],
    title: request.title,
    description: request.description,
    resolved: false,
  };
}

function looseRequest(request, terminals) {
  const tool = request.subject?.toolCall;
  const fields = pendingFields(request);
  // A request for a tool call that only saved history shows takes that
  // message's place when the two are merged by ID.
  const toolCallId = tool?.toolCallId ?? request.toolCallId;
  return {
    id: toolCallId != null ? 'tool:' + toolCallId : requestKey(request),
    role: 'tool',
    kind: fields.kind ?? 'permission',
    name: tool?.name ?? tool?.title ?? request.title ?? 'Permission',
    summary: tool?.name && tool?.rawInput ? toolSummary(tool.name, tool.rawInput) : (tool ? tool.title : ''),
    input: tool?.rawInput,
    ...(tool && shellFields(tool, terminals)),
    ...fields,
  };
}

// A permission subject is a tool call update: it may carry the command or
// input that the transcript does not have yet.
function withSubject(item, subject) {
  if (!subject) return item;
  return { ...item, ...Object.fromEntries(Object.entries(subject).filter(([, v]) => v != null)) };
}

// Maps a CodetteClient transcript and its pending requests to the message
// objects the chat components render. A request merges into the message of
// its tool call; a request without one goes last.
export function toChatMessages(items, pending = [], { running = false, terminals } = {}) {
  const byTool = new Map();
  const loose = [];
  const toolIds = new Set(items.map((i) => i.toolCallId).filter((id) => id != null));
  for (const request of pending) {
    const id = request.subject?.toolCall?.toolCallId ?? request.toolCallId;
    if (id != null && toolIds.has(id) && !byTool.has(id)) byTool.set(id, request);
    else loose.push(request);
  }

  const out = [];
  for (const item of items) {
    if (item.sessionUpdate === 'tool_call_update') {
      const request = byTool.get(item.toolCallId);
      const message = toolMessage(withSubject(item, request?.subject?.toolCall), terminals);
      if (!request) out.push(message);
      else {
        const fields = pendingFields(request);
        // A plan or question keeps its own block; anything else asks for permission.
        out.push({ ...message, ...fields, kind: message.kind === 'regular' ? fields.kind ?? 'regular' : message.kind,
          ...(message.kind === 'question' && fields.questions && { questions: fields.questions }) });
      }
    } else if (item.sessionUpdate === 'user_message' || item.sessionUpdate === 'agent_message') {
      out.push({
        id: 'msg:' + item.messageId,
        role: item.sessionUpdate === 'user_message' ? 'user' : 'assistant',
        text: textOf(item.content),
        ...(item.phase === 'commentary' && { commentary: true }),
      });
    }
  }
  const last = out.findLastIndex((m) => m.role === 'assistant');
  if (running && last >= 0 && last === out.length - 1) out[last] = { ...out[last], streaming: true };
  for (const request of loose) out.push(looseRequest(request, terminals));
  return out;
}

// One list from saved and live messages. Saved messages keep their order; a
// live message replaces the saved message with the same ID, or goes last.
// Saved messages carry the live ID as `key`; live messages use it as `id`.
export function mergeById(saved, live) {
  const out = [...saved];
  const index = new Map();
  saved.forEach((m, i) => m.key != null && index.set(m.key, i));
  for (const m of live) {
    const i = index.get(m.id);
    if (i === undefined) out.push(m);
    // The live Codex adapter can omit the phase recorded in saved history.
    else out[i] = out[i].commentary ? { ...m, commentary: true } : m;
  }
  return out;
}
