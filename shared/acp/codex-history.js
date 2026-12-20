// SPDX-License-Identifier: Apache-2.0

// Codex saves each thread as a JSONL file. Every finished item (a message, a
// command, a file change) is an `event_msg` record of type `item_completed`.
// The item IDs are the ones codex-acp sends live: `messageId` for messages
// (a user message keeps the ID of the prompt that sent it as `client_id`) and
// `toolCallId` for tools. So saved and live messages merge by ID.

// The records a reader needs. Reasoning is encrypted and not shown.
export function isSavedItem(record) {
  return (
    record?.type === 'event_msg' &&
    record.payload?.type === 'item_completed' &&
    record.payload.item?.type !== 'Reasoning'
  );
}

const text = (content) =>
  (content ?? []).filter((c) => typeof c?.text === 'string').map((c) => ({ type: 'text', text: c.text }));

function commandText(command) {
  if (!Array.isArray(command)) return command ?? '';
  return command.length === 3 && command[1] === '-lc' ? command[2] : command.join(' ');
}

function tool(item, fields) {
  return { sessionUpdate: 'tool_call_update', toolCallId: item.id, status: item.status ?? 'completed', ...fields };
}

// One saved item as the ACP transcript entry the live stream would have built.
function toUpdate(item) {
  switch (item.type) {
    case 'UserMessage':
      return { sessionUpdate: 'user_message', messageId: item.client_id ?? item.id, content: text(item.content) };
    case 'AgentMessage':
      return {
        sessionUpdate: 'agent_message', messageId: item.id, content: text(item.content),
        ...(item.phase && { phase: item.phase }),
      };
    case 'CommandExecution': {
      const command = commandText(item.command);
      const failed = item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0);
      return tool(item, {
        kind: 'execute',
        title: command,
        status: item.status === 'cancelled' ? 'cancelled' : failed ? 'failed' : 'completed',
        ...(item.exit_code != null && { exitStatus: { exitCode: item.exit_code } }),
        rawInput: { command, cwd: item.cwd?.replace(/^file:\/\//, '') },
        content: item.aggregated_output ? [{ type: 'content', content: { type: 'text', text: item.aggregated_output } }] : [],
      });
    }
    case 'FileChange':
      return tool(item, { kind: 'edit', title: 'Edit ' + Object.keys(item.changes ?? {}).join(', ') });
    case 'ImageView':
      return tool(item, { kind: 'read', title: 'View ' + (item.path ?? '').replace(/^file:\/\//, '') });
    case 'Extension':
      return tool(item, { kind: 'fetch', title: item.query ?? item.kind ?? 'Extension' });
    case 'DynamicToolCall':
      return tool(item, { title: [item.namespace, item.tool].filter(Boolean).join('.'), rawInput: item.arguments });
    case 'ContextCompaction':
      return null;
    default:
      return tool(item, { title: item.type });
  }
}

// Saved JSONL lines of a Codex thread → ACP transcript entries, in file order.
export function codexTranscript(lines) {
  const out = [];
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isSavedItem(record)) continue;
    const update = toUpdate(record.payload.item);
    if (update) out.push(update);
  }
  return out;
}
