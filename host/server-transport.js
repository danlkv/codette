// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

import { WebSocket } from 'ws';
import {
  WS_CLOSE_TAKEN_OVER,
  WS_CONNECTION_PING,
  WS_CONNECTION_PONG,
} from '../shared/constants.js';

const DEFAULT_TIMINGS = Object.freeze({
  heartbeatIntervalMs: 15_000,
  heartbeatTimeoutMs: 45_000,
  connectTimeoutMs: 20_000,
  reconnectMinMs: 3_000,
  reconnectMaxMs: 30_000,
});

function closeReason(reason) {
  const value = reason?.toString();
  return value ? `: ${value}` : '';
}

/** Owns the host's single live connection to the Codette relay. */
export class HostServerTransport {
  #createUrl;
  #onOpen;
  #onMessage;
  #onTakenOver;
  #onDisconnect;
  #log;
  #timings;
  #current = null;
  #generation = 0;
  #retryAttempt = 0;
  #retryTimer = null;
  #stopped = true;
  #heartbeatSequence = 0;

  constructor({
    createUrl,
    onOpen,
    onMessage,
    onTakenOver,
    onDisconnect,
    log = () => {},
    timings = {},
  }) {
    this.#createUrl = createUrl;
    this.#onOpen = onOpen;
    this.#onMessage = onMessage;
    this.#onTakenOver = onTakenOver;
    this.#onDisconnect = onDisconnect;
    this.#log = log;
    this.#timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  start() {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#retryAttempt = 0;
    void this.#connect();
  }

  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#generation += 1;
    this.#clearRetry();
    const current = this.#current;
    this.#current = null;
    this.#clearAttempt(current);
    try { current?.ws?.close(); } catch {}
  }

  isOpen() {
    return this.#current?.ws?.readyState === WebSocket.OPEN;
  }

  send(data, maxBuffered = Infinity) {
    const ws = this.#current?.ws;
    if (ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > maxBuffered) return false;
    try {
      ws.send(typeof data === 'string' ? data : JSON.stringify(data));
      return true;
    } catch (error) {
      this.#failCurrent('send failed', error);
      return false;
    }
  }

  async #connect() {
    if (this.#stopped) return;
    this.#clearRetry();

    const previous = this.#current;
    const generation = ++this.#generation;
    const abort = new AbortController();
    const current = {
      generation,
      abort,
      ws: null,
      connectTimer: null,
      heartbeatTimer: null,
      lastHeartbeatAckAt: 0,
      pendingHeartbeatIds: new Set(),
    };
    this.#current = current;
    this.#clearAttempt(previous);
    try { previous?.ws?.terminate(); } catch {}

    current.connectTimer = setTimeout(() => {
      if (!this.#isCurrent(current)) return;
      abort.abort();
      this.#failCurrent('connection timed out');
    }, this.#timings.connectTimeoutMs);

    let url;
    try {
      url = await this.#createUrl({ signal: abort.signal });
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrent(current)) return;
      this.#failCurrent('connection setup failed', error);
      return;
    }
    if (!this.#isCurrent(current)) return;

    let ws;
    try {
      ws = new WebSocket(url);
      current.ws = ws;
    } catch (error) {
      this.#failCurrent('websocket creation failed', error);
      return;
    }

    ws.on('open', () => {
      if (!this.#isCurrent(current)) {
        try { ws.terminate(); } catch {}
        return;
      }
      clearTimeout(current.connectTimer);
      current.connectTimer = null;
      this.#retryAttempt = 0;
      current.lastHeartbeatAckAt = Date.now();
      this.#sendHeartbeat(current);
      current.heartbeatTimer = setInterval(
        () => this.#heartbeatTick(current),
        this.#timings.heartbeatIntervalMs,
      );
      void Promise.resolve(this.#onOpen?.()).catch((error) => {
        this.#log('error', 'host open handler failed', { err: String(error?.message ?? error) });
      });
    });

    ws.on('message', (data) => {
      if (!this.#isCurrent(current)) return;
      let frame;
      try { frame = JSON.parse(data.toString()); } catch {}
      if (frame?.type === WS_CONNECTION_PONG) {
        if (current.pendingHeartbeatIds.has(frame.id)) {
          current.lastHeartbeatAckAt = Date.now();
          current.pendingHeartbeatIds.clear();
        }
        return;
      }
      if (frame?.type === WS_CONNECTION_PING) {
        this.send({ type: WS_CONNECTION_PONG, id: frame.id });
        return;
      }
      void Promise.resolve(this.#onMessage?.(data)).catch((error) => {
        this.#log('error', 'host message handler failed', { err: String(error?.message ?? error) });
      });
    });

    ws.on('close', (code, reason) => {
      if (!this.#isCurrent(current)) return;
      this.#current = null;
      this.#clearAttempt(current);
      if (this.#stopped) return;
      if (code === WS_CLOSE_TAKEN_OVER) {
        this.#stopped = true;
        void this.#onTakenOver?.();
        return;
      }
      this.#log('warn', `disconnected from server (${code}${closeReason(reason)}), reconnecting…`);
      this.#scheduleRetry();
    });

    ws.on('error', (error) => {
      if (!this.#isCurrent(current)) return;
      this.#failCurrent('websocket error', error);
    });
  }

  #heartbeatTick(current) {
    if (!this.#isCurrent(current)) return;
    if (Date.now() - current.lastHeartbeatAckAt >= this.#timings.heartbeatTimeoutMs) {
      this.#failCurrent('heartbeat timed out');
      return;
    }
    this.#sendHeartbeat(current);
  }

  #sendHeartbeat(current) {
    if (!this.#isCurrent(current)) return;
    const id = `${current.generation}:${++this.#heartbeatSequence}`;
    current.pendingHeartbeatIds.add(id);
    if (!this.send({ type: WS_CONNECTION_PING, id })) {
      this.#failCurrent('heartbeat send failed');
    }
  }

  #failCurrent(message, error = null) {
    const current = this.#current;
    if (!current || this.#stopped) return;
    this.#current = null;
    this.#clearAttempt(current);
    const data = error ? { err: String(error?.message ?? error) } : null;
    this.#log('warn', `${message}, reconnecting…`, data);
    try { current.ws?.terminate(); } catch {}
    this.#scheduleRetry();
  }

  #scheduleRetry() {
    if (this.#stopped || this.#retryTimer) return;
    const delay = Math.min(
      this.#timings.reconnectMaxMs,
      this.#timings.reconnectMinMs * (2 ** this.#retryAttempt),
    );
    this.#retryAttempt += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      void this.#connect();
    }, delay);
  }

  #isCurrent(current) {
    return !this.#stopped && this.#current === current && current.generation === this.#generation;
  }

  #clearAttempt(current) {
    if (!current) return;
    this.#onDisconnect?.();
    current.abort?.abort();
    if (current.connectTimer) clearTimeout(current.connectTimer);
    if (current.heartbeatTimer) clearInterval(current.heartbeatTimer);
    current.connectTimer = null;
    current.heartbeatTimer = null;
  }

  #clearRetry() {
    if (!this.#retryTimer) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }
}
