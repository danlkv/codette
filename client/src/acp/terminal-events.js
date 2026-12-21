// SPDX-License-Identifier: Apache-2.0
import { writable } from 'svelte/store';

// Browser-only compatibility shim. SessionView currently drops terminal events.
// Tap the decrypted input before CodetteClient consumes it, leaving ACP messages
// and permissions untouched. Tradeoffs: this duplicates session bookkeeping,
// doesn't help the CLI or replay missed output on reconnect, and handles only
// plain UTF-8 previews (no terminal emulation). Move this into SessionView when
// terminal state becomes part of the shared client API.
const LIMIT = 2000;

function applyTerminal(term, update) {
  if ('command' in update) term.command = update.command;
  if ('cwd' in update) term.cwd = update.cwd;
  if ('exitStatus' in update) term.exitStatus = update.exitStatus;
  const chunk = update.sessionUpdate === 'terminal_output_chunk';
  if (!chunk && 'output' in update) {
    // Snapshots replace all previous bytes. Chunks append and may split a
    // UTF-8 character even though each chunk is independently base64 encoded.
    term.decoder = new TextDecoder();
    term.text = '';
    term.total = 0;
  }
  const data = chunk ? update.data : update.output?.data;
  let text = '';
  if (typeof data === 'string') {
    try {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      text = term.decoder.decode(bytes, { stream: true });
    } catch {
      text = '[invalid terminal output]';
    }
  }
  if (update.exitStatus) text += term.decoder.decode();
  term.total += text.length;
  term.text += text.slice(0, LIMIT - term.text.length);
}

export function terminalEvents(stream) {
  const sessions = new Map();
  function session(id) {
    if (!sessions.has(id)) {
      const terminals = new Map();
      sessions.set(id, { terminals, changes: writable(terminals) });
    }
    return sessions.get(id);
  }
  const readable = stream.readable.pipeThrough(new TransformStream({
    transform(message, controller) {
      if (message.method === 'session/update') {
        const { sessionId, update } = message.params;
        if (update._meta?.['codette/stopped']) sessions.delete(sessionId);
        if (update.sessionUpdate === 'terminal_update' || update.sessionUpdate === 'terminal_output_chunk') {
          const { terminals, changes } = session(sessionId);
          const term = terminals.get(update.terminalId) ?? { decoder: new TextDecoder(), text: '', total: 0 };
          applyTerminal(term, update);
          terminals.set(update.terminalId, term);
          changes.set(terminals);
        }
      }
      controller.enqueue(message);
    },
  }));
  return {
    stream: { readable, writable: stream.writable },
    bind: handle => ({ ...handle, terminals: session(handle.id).changes }),
  };
}

// Claude and Codex use one terminal reference per shell call. Join by
// reference, never by name or by assuming toolCallId equals terminalId.
export function shellFields(item, terminals) {
  const ref = item.content?.find(block => block.type === 'terminal');
  if (item.kind !== 'execute' && !ref) return {};
  const term = terminals?.get(ref?.terminalId);
  // OpenCode sends inline text and an exit code in tool metadata.
  const code = item.rawOutput?.metadata?.exit;
  const exit = term?.exitStatus ?? item.exitStatus ?? (Number.isInteger(code) ? { exitCode: code } : undefined);
  const command = item.rawInput?.command ?? term?.command ?? item.title;
  return {
    shell: { command, cwd: term?.cwd ?? item.rawInput?.cwd, exit, cancelled: item.status === 'cancelled' },
    failed: item.status === 'failed' || !!exit?.signal || (exit?.exitCode != null && exit.exitCode !== 0),
    ...(term?.total ? { result: {
      text: term.text + (term.total > LIMIT ? '\n…' : ''),
      total: term.total,
      capped: term.total > LIMIT,
    } } : {}),
  };
}
