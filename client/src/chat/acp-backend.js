// SPDX-License-Identifier: Apache-2.0

import { writable, get } from 'svelte/store';
import {
  messages,
  hostStatus,
  wsOk,
  sessions,
  vibrateOnDone,
  modelRegistry,
  slashRegistry,
  lastContextUsage,
  lastCost,
} from '../store.js';
import { fetchSessions, fetchHistory } from '../utils/api.js';
import { connectToHost } from '../acp/host-connection.js';
import { createChats } from '../acp/chats.js';

const names = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', demo: 'Demo' };

// Connects ChatLayout to the host's chats. The page observes one
// Session at a time; selecting another only changes what it observes.
export function createAcpBackend({ local, getToken, getEncKey, onNavigate }) {
  const chats = createChats({
    api: {
      sessions: () => fetchSessions(getToken()),
      history: (id, params) => fetchHistory(id, params, getToken()),
    },
    connect: ({ cwd, agentId }) =>
      connectToHost({ getToken, cwd, agentId, getKey: local ? null : getEncKey }),
    onTurnEnd: () => get(vibrateOnDone) && navigator.vibrate?.(40),
  });
  const title = writable('');
  const hasMore = writable(false);
  const sendPending = writable(false);
  const outbox = writable([]);
  const agents = writable([]);

  const configOptions = writable([]);
  let shown = null;
  let probe = 0;
  function configure(options) {
    configOptions.set(options);
    const model = options.find((o) => o.configId === 'model');
    modelRegistry.set(model?.options?.flatMap((o) => o.options ?? [o]) ?? []);
  }
  function commands(list) {
    slashRegistry.set(list.map((c) => c.name).filter((name) => name && name !== 'model'));
  }
  let showOff = [];
  const off = [
    chats.sessions.subscribe(sessions.set),
    chats.agents.subscribe((ids) => agents.set(ids.map((id) => ({ id, name: names[id] ?? id })))),
    chats.connected.subscribe(wsOk.set),
    chats.onCreated((session) => session === shown && onNavigate(session.id)),
  ];

  function show(session) {
    if (shown === session) return session;
    showOff.forEach((stop) => stop());
    probe++;
    shown = session;
    showOff = [
      session.messages.subscribe(messages.set),
      session.configOptions.subscribe(configure),
      session.commands.subscribe(commands),
      session.usage.subscribe((data) => {
        lastCost.set(data?.cost?.amount ?? null);
        lastContextUsage.set(
          data?.size && data.used != null
            ? {
                used: data.used,
                total: data.size,
                model: get(configOptions).find((o) => o.configId === 'model')?.currentValue,
              }
            : null,
        );
      }),
      session.title.subscribe(title.set),
      session.hasMore.subscribe(hasMore.set),
      session.busy.subscribe(sendPending.set),
      session.outbox.subscribe(outbox.set),
    ];
    session.open();
    return session;
  }

  const draft = () => (shown && !shown.id ? shown : show(chats.draft()));
  const note = (text) => (shown ?? draft()).note(text);

  return {
    history: {
      title,
      hasMore,
      save() {},
      setContextWindow() {},
      loadEarlier: () => shown?.loadEarlier(),
    },
    agents,
    configOptions,
    resetOptions() {
      probe++;
      configure([]);
      commands([]);
    },
    async loadOptions(agentId, cwd, sessionId) {
      const current = ++probe;
      try {
        const result = await chats.options(agentId, cwd, sessionId);
        if (probe !== current) return;
        configure(result.configOptions ?? []);
        commands(result.availableCommands ?? []);
        if (!result.configOptions?.length) note('This agent offers no settings.');
      } catch (error) {
        if (current === probe) note(error.message);
      }
    },
    hostCwd: chats.cwd,
    sendPending,
    // Sent messages the agent has not taken yet (see session.js).
    outbox,
    retryOutbox: (key) => shown?.retry(key),
    editOutbox: (key) => shown?.edit(key),
    refresh: chats.refresh,
    // File and Git reads outside a session use the workspace itself.
    workspaceId: 'workspace',

    async connect() {
      hostStatus.set('disconnected');
      try {
        await chats.start();
        hostStatus.set('connected');
      } catch (error) {
        note('Could not list chats: ' + error.message);
      }
    },

    close() {
      showOff.forEach((stop) => stop());
      off.forEach((stop) => stop());
      chats.close();
    },

    select(id) {
      show(chats.get(id));
    },

    startNew() {
      show(chats.draft());
    },

    // Messages shown in the page belong to the shown session.
    note,

    send(sessionId, text, clearFn, start) {
      const session = start ? draft() : chats.get(sessionId);
      const values = start?.settings?.values ?? {};
      const configOptions = Object.entries(values).map(([configId, value]) => ({
        configId,
        type: 'id',
        value,
      }));
      return session.submit(text, { ...start, configOptions }, clearFn);
    },

    respond(toolUseId, allow, opts) {
      return shown?.respond(toolUseId, allow, opts);
    },

    control(sessionId, ctl) {
      return chats.get(sessionId).control(ctl);
    },
  };
}
