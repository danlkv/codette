// SPDX-License-Identifier: Apache-2.0

// A client's live transcript: complete messages and tool calls keyed by ID,
// plus the latest state. Other update kinds do not change the transcript.
export class SessionView {
  state = { sessionUpdate: 'state_update', state: 'idle' };
  messages = new Map();

  apply(update) {
    const { sessionUpdate: kind, messageId, content } = update;
    const key = update.toolCallId != null ? 'tool:' + update.toolCallId : 'message:' + messageId;
    if (kind === 'state_update') {
      this.state = update;
    } else if (['user_message', 'agent_message', 'agent_thought'].includes(kind)) {
      const previous = this.messages.get(key);
      this.messages.set(key, { ...previous, ...update, content: content ?? previous?.content ?? [] });
    } else if (['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk'].includes(kind)) {
      const previous = this.messages.get(key) ?? {
        sessionUpdate: kind.slice(0, -6),
        messageId,
        content: [],
      };
      this.messages.set(key, { ...previous, content: [...previous.content, content] });
    } else if (kind === 'tool_call_update' || kind === 'tool_call_content_chunk') {
      const previous = this.messages.get(key) ?? {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
      };
      this.messages.set(
        key,
        kind === 'tool_call_update'
          ? { ...previous, ...update }
          : { ...previous, content: [...(previous.content ?? []), content] },
      );
    }
  }
}

export const initialize = {
  protocolVersion: 2,
  info: { name: 'codette', version: '0.1.0' },
  capabilities: { elicitation: { form: {} } },
};
export const cancelled = { outcome: { outcome: 'cancelled' } };
export const formCancelled = { action: 'cancel' };
