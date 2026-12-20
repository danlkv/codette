// SPDX-License-Identifier: Apache-2.0
import { createHistory } from '../host/history.js';
import { codexTranscript } from '../shared/acp/codex-history.js';

const LIMIT = 200; // saved lines to read

const textOf = (content) => content.map((c) => c.text ?? '').join('');

// The latest saved messages of a Claude or Codex session, keyed by the IDs the live
// stream uses ('msg:' + message id or uuid, 'tool:' + tool use id). A terminal
// that joins prints them, since joining delivers only later updates.
export function savedMessages(sessionId) {
  const page = createHistory().page({ sessionId, limit: LIMIT });
  const out = new Map();
  const codex = codexTranscript(page?.lines ?? []);
  for (const item of codex) {
    if (item.toolCallId != null) out.set('tool:' + item.toolCallId, { kind: 'tool', text: item.title });
    else out.set('msg:' + item.messageId, { kind: item.sessionUpdate === 'user_message' ? 'user' : 'agent', text: textOf(item.content) });
  }
  if (codex.length) return [...out];
  for (const line of page?.lines ?? []) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const content = ev.message?.content;
    if (ev.type === 'user' && typeof content === 'string' && ev.uuid && !content.startsWith('<')) {
      out.set('msg:' + ev.uuid, { kind: 'user', text: content });
    } else if (ev.type === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text' && ev.message.id) {
          const key = 'msg:' + ev.message.id;
          out.set(key, { kind: 'agent', text: (out.get(key)?.text ?? '') + block.text });
        } else if (block.type === 'tool_use') out.set('tool:' + block.id, { kind: 'tool', text: block.name });
      }
    }
  }
  return [...out];
}
