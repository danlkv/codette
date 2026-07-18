// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import {
  WS_CLOSE_TAKEN_OVER,
  WS_CONNECTION_PING,
  WS_CONNECTION_PONG,
} from '../shared/constants.js';
import { HostServerTransport } from './server-transport.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(predicate, { timeoutMs = 1_000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not reached before timeout');
    await delay(intervalMs);
  }
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function createRelay({ acknowledge = true, takeOver = false, sendDomain = false } = {}) {
  const server = createHttpServer();
  const wss = new WebSocketServer({ server });
  const sockets = new Set();
  let connections = 0;
  let pings = 0;

  wss.on('connection', ws => {
    connections += 1;
    sockets.add(ws);
    ws.once('close', () => sockets.delete(ws));
    if (takeOver) {
      setTimeout(() => ws.close(WS_CLOSE_TAKEN_OVER, 'taken over'), 5);
      return;
    }
    ws.on('message', data => {
      let frame;
      try { frame = JSON.parse(data.toString()); } catch { return; }
      if (frame.type !== WS_CONNECTION_PING) return;
      pings += 1;
      if (acknowledge) ws.send(JSON.stringify({ type: WS_CONNECTION_PONG, id: frame.id }));
      if (sendDomain && pings === 1) ws.send(JSON.stringify({ type: 'domain_event', value: 1 }));
    });
  });

  const port = await listen(server);
  return {
    url: `ws://127.0.0.1:${port}`,
    get connections() { return connections; },
    get pings() { return pings; },
    async close() {
      for (const ws of sockets) ws.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function createTransport(relay, overrides = {}) {
  const logs = [];
  const messages = [];
  let opens = 0;
  const transport = new HostServerTransport({
    createUrl: async () => relay.url,
    onOpen: () => { opens += 1; },
    onMessage: data => { messages.push(JSON.parse(data.toString())); },
    onTakenOver: overrides.onTakenOver,
    log: (level, message, data) => logs.push({ level, message, data }),
    timings: {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 80,
      connectTimeoutMs: 200,
      reconnectMinMs: 15,
      reconnectMaxMs: 15,
      ...overrides.timings,
    },
  });
  return {
    transport,
    logs,
    messages,
    get opens() { return opens; },
  };
}

test('acknowledged heartbeats keep a real WebSocket connected and hide control frames', async t => {
  const relay = await createRelay({ acknowledge: true, sendDomain: true });
  const subject = createTransport(relay);
  t.after(async () => { subject.transport.stop(); await relay.close(); });

  subject.transport.start();
  await waitUntil(() => subject.messages.length === 1);
  await delay(140);

  assert.equal(subject.opens, 1);
  assert.equal(relay.connections, 1);
  assert.ok(relay.pings >= 4);
  assert.equal(subject.transport.isOpen(), true);
  assert.deepEqual(subject.messages, [{ type: 'domain_event', value: 1 }]);
});

test('missing heartbeat acknowledgements terminate a half-open socket and reconnect', async t => {
  const relay = await createRelay({ acknowledge: false });
  const subject = createTransport(relay);
  t.after(async () => { subject.transport.stop(); await relay.close(); });

  subject.transport.start();
  await waitUntil(() => relay.connections >= 2 && subject.opens >= 2, { timeoutMs: 1_000 });

  assert.ok(subject.logs.some(entry => entry.message === 'heartbeat timed out, reconnecting…'));
});

test('a hung real WebSocket handshake is bounded by the connection timeout', async t => {
  const sockets = new Set();
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const port = await listen(server);
  let attempts = 0;
  const logs = [];
  const transport = new HostServerTransport({
    createUrl: async () => {
      attempts += 1;
      return `ws://127.0.0.1:${port}`;
    },
    log: (level, message, data) => logs.push({ level, message, data }),
    timings: {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 80,
      connectTimeoutMs: 50,
      reconnectMinMs: 10,
      reconnectMaxMs: 10,
    },
  });
  t.after(async () => {
    transport.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });

  transport.start();
  await waitUntil(() => attempts >= 2, { timeoutMs: 1_000 });

  assert.ok(logs.some(entry => entry.message === 'connection timed out, reconnecting…'));
});

test('takeover closes the current transport without reconnecting', async t => {
  const relay = await createRelay({ takeOver: true });
  let takenOver = 0;
  const subject = createTransport(relay, { onTakenOver: () => { takenOver += 1; } });
  t.after(async () => { subject.transport.stop(); await relay.close(); });

  subject.transport.start();
  await waitUntil(() => takenOver === 1);
  await delay(80);

  assert.equal(relay.connections, 1);
  assert.equal(subject.transport.isOpen(), false);
});
