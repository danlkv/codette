// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// Background work: subagents, background shell commands and watches.
// A task starts when the result of its call reports a task id, and ends on a
// stop call or a notification with a status for that id.

function analyze(items) {
  const calls = new Map(), tasks = new Map();
  const end = (taskId, item, reason) => {
    const task = tasks.get(taskId);
    // An end without a time is skipped, so endedAt and endReason are null together.
    if (task && task.endReason === null && item.timestamp != null) {
      task.endedAt = item.timestamp;
      task.endReason = reason;
    }
  };
  for (const it of items) {
    if (it.kind === 'tool_call') {
      const { op } = it;
      if (op.type === 'task') calls.set(it.callId, { call: it, kind: op.kind, label: op.label });
      else if (op.type === 'shell' && op.background) calls.set(it.callId, { call: it, kind: 'bash', label: op.command });
      else if (op.type === 'stop_task') end(op.taskId, it, 'stopped');
    } else if (it.kind === 'tool_result' && it.taskId && calls.has(it.callId) && !tasks.has(it.taskId)) {
      const { call, kind, label } = calls.get(it.callId);
      tasks.set(it.taskId, { line: call.source.line, timestamp: call.timestamp, taskId: it.taskId, kind, label,
        startedAt: call.timestamp, endedAt: null, endReason: null });
    } else if (it.notification?.status) {
      end(it.notification.taskId, it, it.notification.status);
    }
  }
  return [...tasks.values()];
}

export default { name: 'tasks', analyze };
