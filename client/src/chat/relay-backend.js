// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

import { writable, get } from 'svelte/store';
import { messages, hostStatus, wsOk, sessions, currentSessionId, sessionData, modelRegistry, vibrateOnDone } from '../store.js';
import { legacyAgents } from '../lib/agents.js';
import { refreshToken } from '../utils/auth-refresh.js';
import { wtrace } from '../utils/trace.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import { createHistory } from './history.js';

const dedupById = arr => [...new Map(arr.map(s => [s.id, s])).values()];

// The relay protocol: one WebSocket to the relay carries every session of the
// account, optionally end-to-end encrypted. Saved history uses HTTP.
//
// Every backend exposes the same stores and methods; ChatLayout only renders.
export function createRelayBackend({ getToken, getEncKey, parser, onNavigate, onSystem, onLogout }) {
  const history = createHistory({ getToken, parser: { ...parser, applyLines: (lines) => withPerms(parser.applyLines(lines)) } });
  const agents = writable(legacyAgents);
  const hostCwd = writable(null);
  const sendPending = writable(false);

  let ws;
  let destroyed = false;
  let awaitingNewSession = false;
  let pendingClearFn = null;
  let pendingEchoTimer = null;
  const pendingPerms = new Map(); // toolUseId → permFields of an open request

  async function wsSend(msg) {
    const encKey = getEncKey();
    if (ws?.readyState !== 1) return;
    wtrace('client', 'server', msg.type, msg.sessionId, { e2e: !!encKey });
    if (encKey) {
      try {
        const { type, ...rest } = msg;
        const { nonce, ciphertext } = await encrypt(encKey, JSON.stringify(rest));
        ws.send(JSON.stringify({ type, nonce, ciphertext }));
        return;
      } catch (e) {
        console.error('[e2e] encrypt failed:', e);
        return;
      }
    }
    ws.send(JSON.stringify(msg));
  }

  // `fresh` is a token that refreshToken just returned; the prop may lag behind it.
  function connect(fresh) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(fresh ?? getToken())}`);
    ws = sock;
    sock.onopen = () => {
      if (!destroyed && ws === sock) {
        wsOk.set(true);
        wsSend({ type: 'list_sessions' });
      }
    };
    sock.onclose = (e) => {
      wsOk.set(false);
      if (destroyed || ws !== sock) return;
      // 1008 = token rejected (expired or revoked): silently refresh, then
      // reconnect with the new token. Credential failure triggers onAuthFailure
      // (login screen) via auth-refresh config; transient refresh failure falls
      // back to the 3 s retry loop like any other close (e.g. 4503 host down).
      if (e.code === 1008) {
        refreshToken().then((t) => connect(t)).catch((err) => {
          if (!err.credential && !destroyed && ws === sock) setTimeout(() => connect(), 3000);
        });
      } else setTimeout(() => connect(), 3000);
    };
    sock.onerror = () => {};
    sock.onmessage = async ({ data }) => {
      if (destroyed) return;
      const encKey = getEncKey();
      let msg;
      try { msg = JSON.parse(data); } catch { return; }

      // Decrypt per-field encrypted messages (type stays plaintext, rest in ciphertext).
      if (msg.nonce && msg.ciphertext && encKey) {
        try {
          const inner = JSON.parse(await decrypt(encKey, msg.nonce, msg.ciphertext));
          msg = { type: msg.type, ...inner };
          wtrace('server', 'client', msg.type, msg.sessionId, { e2e: 'decrypted' });
        } catch (e) {
          console.error('[e2e] decrypt failed, key mismatch — forcing re-login:', e);
          onLogout();
          return;
        }
      } else if (msg.nonce && msg.ciphertext && !encKey) {
        // Encrypted message but no key — need to re-login
        console.warn('[e2e] encrypted message received but no key, forcing re-login');
        onLogout();
        return;
      } else if (encKey && msg.type !== 'host_status') {
        // Reject plaintext when keys exist (downgrade protection)
        console.warn('[e2e] dropping plaintext message while keys exist:', msg.type);
        return;
      } else {
        wtrace('server', 'client', msg.type, msg.sessionId);
      }
      handle(msg);
    };
  }

  // Attaches each open request to its tool message. A request stays open
  // until the user answers it or the tool's result arrives, so it survives
  // switching chats and reloading the history.
  function withPerms(ms) {
    if (!pendingPerms.size) return ms;
    return ms.map(m => {
      const pf = m.toolId && pendingPerms.get(m.toolId);
      if (!pf) return m;
      if (m.result) { pendingPerms.delete(m.toolId); return m; }
      return { ...m, ...pf };
    });
  }
  const applyPendingPerms = () => messages.update(withPerms);

  function handle(msg) {
    if (msg.type === 'agent_ctl_result') {
      if (msg.event === 'set_model') {
        onSystem(msg.ok ? `model → ${msg.model}` : `model switch failed: ${msg.error ?? 'unknown error'}`);
      }
    }
    else if (msg.type === 'session_list') {
      agents.set(msg.agents ?? legacyAgents);
      const incoming = dedupById(msg.sessions ?? []);
      sessions.update(list => {
        const filesMap = new Map(list.map(s => [s.id, s.files]));
        return incoming.map(s => filesMap.has(s.id) ? { ...s, files: filesMap.get(s.id) } : s);
      });
      if (msg.hostCwd) hostCwd.set(msg.hostCwd);
      if (Array.isArray(msg.models) && msg.models.length) modelRegistry.set(msg.models);
    }
    else if (msg.type === 'claude_line') {
      const { sessionId, line } = msg;
      if (sessionId === get(currentSessionId)) {
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'user' && typeof ev.message?.content === 'string') {
            clearTimeout(pendingEchoTimer);
            sendPending.set(false);
            pendingClearFn?.();
            pendingClearFn = null;
          }
        } catch {}
        if (!history.push(line)) return;
        parser.parseLine(line, true);
        applyPendingPerms();
        try { const ev = JSON.parse(line); if (ev.type === 'assistant') history.filesChanged(sessionId); } catch {}
      } else {
        if (!sessionData.has(sessionId)) sessionData.set(sessionId, []);
        sessionData.get(sessionId).push(line);
      }
    }
    else if (msg.type === 'agent_event') {
      const toState = ev => ev === 'idle' ? 'idle' : (ev === 'started' || ev === 'streaming') ? 'running' : null;
      if (msg.states) {
        sessions.update(list => list.map(s =>
          msg.states[s.id] !== undefined ? { ...s, agentState: toState(msg.states[s.id]) } : s
        ));
      } else {
        const { sessionId, event } = msg;
        sessions.update(list => list.map(s =>
          s.id === sessionId ? { ...s, agentState: toState(event) } : s
        ));
        if (event === 'idle' && sessionId === get(currentSessionId) && get(vibrateOnDone)) {
          navigator.vibrate?.(40);
        }
        if (awaitingNewSession && event === 'started' && sessionId !== get(currentSessionId)) {
          awaitingNewSession = false;
          onNavigate(sessionId);
        }
      }
    }
    else if (msg.type === 'permission_request') {
      const { sessionId: sid, toolUseId, toolName, title, displayName, description } = msg;
      pendingPerms.set(toolUseId, { toolUseId, toolName, displayName, title, description, resolved: false });
      if (sid === get(currentSessionId)) applyPendingPerms();
    }
    else if (msg.type === 'host_status') {
      hostStatus.set(msg.connected ? 'connected' : 'disconnected');
      if (!msg.connected) parser.finalizeIncomplete();
    }
  }

  return {
    history,
    agents,
    hostCwd,
    sendPending,

    connect,
    close() {
      destroyed = true;
      history.save();
      ws?.close();
    },

    // Shows session `id`. The previous session's lines stay in memory so
    // switching back needs no fetch.
    async select(id, previous) {
      if (previous && previous !== '__new__') sessionData.set(previous, [...history.lines]);
      history.reset();
      const kept = sessionData.get(id);
      if (kept?.length > 0) history.restore(id, kept);
      else await history.load(id);
    },

    startNew() {
      history.reset();
      messages.set([]);
    },

    // `start` describes a new session: { agentId, settings, cwd }.
    send(sessionId, text, clearFn, start) {
      if (start) {
        awaitingNewSession = true;
        clearFn?.();
        wsSend({ type: 'user', sessionId: '__new__', message: { role: 'user', content: text },
          cwd: start.cwd ?? get(hostCwd), codette_settings: start.settings });
        return;
      }
      if (ws?.readyState !== 1) return;
      sendPending.set(true);
      pendingClearFn = clearFn ?? null;
      clearTimeout(pendingEchoTimer);
      pendingEchoTimer = setTimeout(() => {
        sendPending.set(false);
        pendingClearFn = null;
      }, 8000);
      wsSend({ type: 'user', sessionId, message: { role: 'user', content: text } });
    },

    respond(toolUseId, allow, opts = {}) {
      pendingPerms.delete(toolUseId);
      wsSend({ type: 'permission_response', toolUseId, allow, ...opts });
      messages.update(ms => ms.map(m =>
        m.toolUseId === toolUseId ? { ...m, resolved: true, decision: allow ? 'allowed' : 'denied' } : m
      ));
    },

    control(sessionId, ctl) {
      wsSend({ type: 'agent_ctl', sessionId, ...ctl });
    },
  };
}
