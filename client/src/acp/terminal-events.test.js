// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { terminalEvents, shellFields } from './terminal-events.js';

test('terminal snapshots and split UTF-8 chunks stay scoped to the referenced session and terminal', async () => {
  const source = new TransformStream();
  const writer = source.writable.getWriter();
  const events = terminalEvents(source);
  const reader = events.stream.readable.getReader();
  const item = { name: 'Bash', kind: 'execute', toolCallId: 'tool', content: [{ type: 'terminal', terminalId: 't' }] };
  const fields = id => shellFields(item, get(events.bind({ id }).terminals));
  async function send(sessionId, patch) {
    const update = { sessionUpdate: 'terminal_update', terminalId: 't', ...patch };
    const msg = { method: 'session/update', params: { sessionId, update } };
    const [, received] = await Promise.all([writer.write(msg), reader.read()]);
    assert.equal(received.value, msg);
  }
  await send('a', { command: 'echo', output: { data: btoa('old') } });
  await send('b', { output: { data: btoa('other') } });
  await send('a', { output: { data: btoa('hello ') } });
  for (const byte of new TextEncoder().encode('🌍')) {
    await send('a', { sessionUpdate: 'terminal_output_chunk', data: btoa(String.fromCharCode(byte)) });
  }
  await send('a', { exitStatus: { exitCode: 0 } });
  assert.equal(fields('a').shell.command, 'echo');
  assert.equal(fields('a').shell.exit.exitCode, 0);
  assert.equal(fields('a').result.text, 'hello 🌍');
  assert.equal(fields('b').result.text, 'other');
  await send('a', { output: null });
  assert.equal(fields('a').result, undefined);
  await writer.close();
});
