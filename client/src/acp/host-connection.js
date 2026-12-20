// SPDX-License-Identifier: Apache-2.0
import { terminalEvents } from './terminal-events.js';
import { writable } from 'svelte/store';
import { CodetteClient } from '../../../shared/acp/client.js';
import { encryptedStream } from '../../../shared/acp/encrypted-stream.js';
import { webSocketStream } from '../../../shared/acp/websocket.js';

const RETRY_MS = 2000;

function open(url, protocols) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('Could not connect to the host'));
  });
}

// One transport per selected agent. Reconnect the transport without ever
// resending a prompt. The session list tells us which chats are still live.
export function connectToHost({ getToken, getKey, cwd, agentId }) {
  const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  const status = writable('connecting');
  const pending = writable([]);
  let client, socket, bindTerminals;
  let stopped = false;
  let retry;
  let unsubscribe;

  function disconnected() {
    unsubscribe?.();
    client = socket = bindTerminals = undefined;
    pending.set([]);
    if (!stopped) {
      status.set('disconnected');
      retry = setTimeout(connect, RETRY_MS);
    }
  }

  async function connect() {
    status.set('connecting');
    let ws;
    try {
      ws = await open(url, ['acp', 'codette.' + getToken()]);
      if (stopped) return ws.close();
      socket = ws;
      ws.addEventListener('close', () => {
        if (socket === ws) disconnected();
      });
      const wire = webSocketStream(ws);
      const stream = getKey ? await encryptedStream(wire, getKey(), 'client') : wire;
      if (socket !== ws) return;
      const events = terminalEvents(stream);
      const next = new CodetteClient(events.stream, { cwd, agentId });
      await next.start();
      if (stopped || socket !== ws) return next.disconnect();
      client = next;
      bindTerminals = events.bind;
      unsubscribe = next.pending.subscribe(pending.set);
      status.set('connected');
    } catch {
      if (ws) ws.close();
      else disconnected();
    }
  }

  function close() {
    stopped = true;
    clearTimeout(retry);
    client?.disconnect();
    socket?.close();
  }

  function current() {
    if (!client) throw new Error('Not connected');
    return client;
  }

  connect();
  return {
    status,
    pending,
    close,
    attach: (id, cwd) => current().attach(id, { cwd }).then(bindTerminals),
    create: (options) => current().create(options).then(bindTerminals),
    options: (params) => current().options(params),
  };
}
