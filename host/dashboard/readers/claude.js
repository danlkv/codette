// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Claude Code session reader ───────────────────────────────────────────────
// Converts a session `.jsonl` (doc/claude-jsonl.md) into harness-generic Items.
// The only place that knows Claude tool names and event types.

const FILE_OPS = { Read: 'read', Edit: 'update', MultiEdit: 'update', NotebookEdit: 'update', Write: 'write' };
const TASK_KINDS = { Agent: 'subagent', Task: 'subagent', Monitor: 'watch' };

function opOf(name, input = {}) {
  if (name === 'Bash') return { type: 'shell', command: input.command ?? '', background: !!input.run_in_background };
  if (FILE_OPS[name]) return { type: 'file', path: input.file_path ?? input.notebook_path ?? null, operation: FILE_OPS[name] };
  if (TASK_KINDS[name]) return { type: 'task', kind: TASK_KINDS[name], label: input.description ?? null };
  if (name === 'TaskStop') return { type: 'stop_task', taskId: input.task_id ?? null };
  return { type: 'none' };
}

function outputText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b?.type === 'text').map(b => b.text).join('\n');
}

const taskIdIn = text => text.match(/\(task (\w+)|with ID: (\w+)|agentId: (\w+)/)?.slice(1).find(Boolean) ?? null;
const tag = (text, name) => text.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1].trim() ?? null;

const isNotification = text => typeof text === 'string' && text.startsWith('<task-notification>');

function notification(text) {
  const status = tag(text, 'status') ?? (tag(text, 'event')?.startsWith('[Monitor expired') ? 'expired' : null);
  return { taskId: tag(text, 'task-id'), status };
}

function userMessage(text, ev, base) {
  const item = { ...base, kind: 'message', role: 'user', text, reasoning: false };
  if (isNotification(text)) {
    item.meta = true;
    item.notification = notification(text);
  } else if (text.startsWith('<')) item.meta = true;
  return item;
}

function blockItem(block, ev, base) {
  const role = ev.type;
  switch (block?.type) {
    case 'text':
      return role === 'user' ? userMessage(block.text ?? '', ev, base)
        : { ...base, kind: 'message', role, text: block.text ?? '', reasoning: false };
    case 'thinking':
      if (role === 'assistant') return { ...base, kind: 'message', role, text: block.thinking ?? '', reasoning: true };
      break;
    case 'tool_use':
      if (role === 'assistant') {
        return { ...base, kind: 'tool_call', callId: block.id ?? null, name: block.name ?? null,
          input: block.input ?? null, op: opOf(block.name, block.input ?? {}) };
      }
      break;
    case 'tool_result':
      if (role === 'user') {
        const output = outputText(block.content);
        const files = ev.toolUseResult?.bashEditDiff?.files;
        return { ...base, kind: 'tool_result', callId: block.tool_use_id ?? null, output,
          isError: !!block.is_error, extra: ev.toolUseResult ?? null,
          // A synchronous subagent also prints its agentId, but has already finished.
          taskId: ev.toolUseResult?.status === 'completed' ? null : taskIdIn(output),
          changedFiles: Array.isArray(files) ? files.map(f => f.filePath) : null };
      }
      break;
  }
  return { ...base, kind: 'other', type: block?.type ?? 'invalid' };
}

function eventItems(ev, base) {
  if (ev.type === 'ai-title') return [{ ...base, kind: 'other', type: 'ai-title', text: ev.aiTitle ?? '' }];
  if (ev.type === 'custom-title') return [{ ...base, kind: 'other', type: 'custom-title', text: ev.customTitle ?? '' }];
  if (ev.type === 'queue-operation' && ev.operation === 'enqueue' && isNotification(ev.content)) {
    return [{ ...base, kind: 'other', type: ev.type, notification: notification(ev.content) }];
  }
  if (ev.type !== 'user' && ev.type !== 'assistant') return [{ ...base, kind: 'other', type: ev.type ?? 'invalid' }];
  const content = ev.message?.content;
  if (typeof content === 'string') {
    return [ev.type === 'user' ? userMessage(content, ev, base)
      : { ...base, kind: 'message', role: 'assistant', text: content, reasoning: false }];
  }
  if (!Array.isArray(content)) return [{ ...base, kind: 'other', type: ev.type }];
  return content.map(b => blockItem(b, ev, base));
}

function read(text) {
  const items = [];
  String(text ?? '').split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    const source = { line: i + 1, raw };
    let ev;
    try { ev = JSON.parse(raw); } catch { ev = null; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      items.push({ kind: 'other', type: 'invalid', timestamp: null, cwd: null, sidechain: false, meta: false, source });
      return;
    }
    const ts = Date.parse(ev.timestamp);
    const base = { timestamp: Number.isNaN(ts) ? null : ts, cwd: ev.cwd ?? null,
      sidechain: !!ev.isSidechain, meta: !!ev.isMeta, source };
    items.push(...eventItems(ev, base));
  });
  return items;
}

export default { harness: 'claude', read };
