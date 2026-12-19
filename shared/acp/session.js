// SPDX-License-Identifier: Apache-2.0

// The first profile supports messages, tool calls and foreground state. Store complete
// messages so a late join never starts with an append to an unknown message.
export class SessionView {
  state = { sessionUpdate: 'state_update', state: 'idle' };
  messages = new Map();
  replayable = true;

  apply(update) {
    const { sessionUpdate: kind, messageId, content } = update;
    const key = update.toolCallId != null ? 'tool:' + update.toolCallId : 'message:' + messageId;
    if (kind === 'state_update') {
      this.state = update;
      if (update.background?.length) this.replayable = false;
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
    } else if (
      ![
        'replay_complete',
        'notice',
        'usage_update',
        'session_info_update',
        'config_option_update',
        'available_commands_update',
      ].includes(kind)
    ) {
      // Never claim complete history for a kind we cannot reconstruct.
      this.replayable = false;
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
