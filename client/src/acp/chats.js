// SPDX-License-Identifier: Apache-2.0

import { writable, get } from 'svelte/store';
import { createSession } from './session.js';

const CONNECT_TIMEOUT_MS = 15000;
// Saved titles change, and an agent may start from the terminal.
const POLL_MS = 5000;

// HTTP supplies the sidebar, including live chats started on another device.
// A chat opens its agent connection when it has live work or the user sends.
export function createChats({ api, connect, pollMs = POLL_MS, onTurnEnd = () => {} }) {
  const sessions = writable([]);
  const agents = writable([]);
  const pending = writable([]);
  const cwd = writable(null);
  const connected = writable(true);
  const byId = new Map();
  const hosts = new Map();
  const hostOff = [];
  const createdListeners = new Set();
  let rows = new Map();
  let poll,
    closed = false,
    revision = 0,
    creating = 0;

  function publish() {
    if (creating) return;
    sessions.set(
      [...rows.values()].map((row) => {
        const session = byId.get(row.id);
        const state = session?.state;
        const agentState = state ? (state === 'idle' ? 'idle' : 'running') : row.agentState;
        return { ...row, agentState, files: session?.files ?? row.files };
      }),
    );
  }

  async function refresh() {
    const current = ++revision;
    const data = await api.sessions();
    if (closed || current !== revision) return;
    agents.set(data.agents ?? [data.agent ?? 'claude']);
    cwd.set(data.hostCwd);
    rows = new Map(data.sessions.map((row) => [row.id, row]));
    publish();
    for (const session of byId.values()) session.follow();
  }

  function activate(agentId) {
    if (!get(agents).includes(agentId))
      return Promise.reject(new Error('This host does not offer ' + agentId));
    let host = hosts.get(agentId);
    if (!host) {
      host = connect({ cwd: get(cwd), agentId });
      hosts.set(agentId, host);
      const all = () => [...hosts.values()];
      let reconnect = false;
      hostOff.push(
        host.status.subscribe((status) => {
          connected.set(all().some((h) => get(h.status) === 'connected'));
          if (status === 'disconnected') {
            reconnect = true;
            for (const session of byId.values()) if (session.agentId === agentId) session.unbind();
          } else if (reconnect && status === 'connected') {
            reconnect = false;
            refresh().catch(() => {});
          }
        }),
        host.pending.subscribe(() => pending.set(all().flatMap((h) => get(h.pending)))),
      );
    }
    if (get(host.status) === 'connected') return Promise.resolve(host);
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        reject(new Error('The host did not answer'));
      }, CONNECT_TIMEOUT_MS);
      off = host.status.subscribe((status) => {
        if (status !== 'connected') return;
        clearTimeout(timer);
        queueMicrotask(() => off());
        resolve(host);
      });
    });
  }

  // Operations shared by the chat objects.
  const internal = {
    history: (id, params) => api.history(id, params),
    cwd: (id) => rows.get(id)?.cwd ?? get(cwd),
    owner: (id) => rows.get(id)?.agentId ?? get(agents)[0],
    pending: () => get(pending),
    onPending: pending.subscribe,
    isSaved: (id) => rows.has(id) && rows.get(id).saved !== false,
    isLive: (id) => !!rows.get(id)?.agentState,
    stopped(id) {
      if (rows.has(id)) rows.get(id).agentState = null;
      publish();
      refresh().catch(() => {});
    },
    async attach(id) {
      const host = await activate(internal.owner(id));
      const handle = await host.attach(id, internal.cwd(id));
      if (rows.has(id)) rows.get(id).agentState = handle.state.get();
      return handle;
    },
    async create(session, options) {
      const host = await activate(session.agentId);
      creating++;
      try {
        const handle = await host.create(options);
        revision++;
        byId.set(handle.id, session);
        rows = new Map([
          [
            handle.id,
            {
              id: handle.id,
              agentId: session.agentId,
              cwd: options.cwd ?? get(cwd),
              title: 'New session',
              ts: Date.now(),
              agentState: 'idle',
              saved: false,
            },
          ],
          ...rows,
        ]);
        session.bind(handle);
        for (const fn of createdListeners) fn(session);
      } finally {
        creating--;
        publish();
      }
    },
    changed: publish,
    turnEnded() {
      onTurnEnd();
      refresh().catch(() => {});
    },
  };

  return {
    sessions,
    agents,
    cwd,
    refresh,
    async options(agentId, dir, sessionId) {
      const host = await activate(agentId);
      return host.options({ cwd: dir ?? internal.cwd(sessionId), sessionId });
    },
    connected,

    async start() {
      try {
        await refresh();
      } finally {
        if (!closed) poll ??= setInterval(() => refresh().catch(() => {}), pollMs);
      }
    },

    get(id) {
      let session = byId.get(id);
      if (!session) {
        session = createSession(internal, id);
        byId.set(id, session);
      }
      return session;
    },

    // A session that does not exist yet. Its first submission creates it.
    draft() {
      return createSession(internal);
    },

    // A draft acquires its id when the agent accepts session/new.
    onCreated(fn) {
      createdListeners.add(fn);
      return () => createdListeners.delete(fn);
    },

    close() {
      closed = true;
      clearInterval(poll);
      hostOff.forEach((stop) => stop());
      for (const host of hosts.values()) host.close();
    },
  };
}
