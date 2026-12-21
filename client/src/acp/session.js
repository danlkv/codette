// SPDX-License-Identifier: Apache-2.0

import { get, writable } from 'svelte/store';
import { createParser } from '../lib/parser.js';
import { extractFilesFromLines, extractLiveFiles } from '../chat/files.js';
import { toChatMessages, mergeById, requestKey, formQuestions, formContent } from './transcript.js';
import { savedTranscript } from '../../../shared/acp/saved.js';

const LOAD_LIMIT = 200;
const BATCH_SIZE = 400;

function parseSaved(id, lines) {
  const items = savedTranscript(lines);
  if (items) {
    const messages = toChatMessages(items).map(m => ({ ...m, key: m.id }));
    const title = messages.find(m => m.role === 'user')?.text.slice(0, 80) ?? '';
    return { title, messages, lines, usage: null };
  }
  const lastCost = writable(null),
    lastContextUsage = writable(null);
  const parser = createParser({
    messages: writable([]),
    currentSessionId: writable(id),
    lastCost,
    lastUsage: writable(null),
    lastContextUsage,
    onContextWindow() {},
  });
  let title = '';
  const kept = [];
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'ai-title') {
        title = ev.aiTitle || title;
        continue;
      }
    } catch {}
    kept.push(line);
  }
  const messages = parser.applyLines(kept);
  const context = get(lastContextUsage);
  return {
    title,
    messages,
    lines: kept,
    usage: { used: context?.used, size: context?.total, cost: { amount: get(lastCost) } },
  };
}

// One conversation. It exists whether or not the page shows
// it, and every operation it starts completes against it.
//
// `messages` has one writer, render(). It merges saved history (read over
// HTTP) with live updates received since joining, by message ID.
// `ws` is the chat list's internal interface (see chats.js).
export function createSession(ws, initialId = null) {
  const messages = writable([]);
  // new → starting → live, or saved / joining → live | failed
  const status = writable(initialId ? 'saved' : 'new');
  let phase = initialId ? 'saved' : 'new';
  const setStatus = (value) => status.set((phase = value));
  const title = writable('');
  const configOptions = writable([]);
  const commands = writable([]);
  const usage = writable(null);
  const hasMore = writable(false);
  const busy = writable(false); // true while the session is being created
  // Messages sent but not yet taken by the agent, in send order. The agent
  // takes a mid-turn message only at its next step; its user_message then
  // appears in the transcript where the agent read it.
  const outbox = writable([]);
  let outboxCount = 0;
  let usersSeen = new Set(); // user_message IDs already matched against the outbox

  let id = initialId;
  let saved = { messages: [], lines: [], start: 0, files: null };
  let loading = null; // the first saved-history load
  let earlier = null;
  let handle = null;
  let terminals;
  let live = []; // live messages since joining; kept after a disconnect
  let liveFiles = [];
  let off = [];
  let notes = [];
  let noteCount = 0;
  let creating = null;
  let joining = null;
  let wanted = false; // the page has opened this session

  function render() {
    if (handle) {
      const pending = ws.pending().filter((r) => r.sessionId === id);
      live = toChatMessages(handle.transcript.get(), pending, { terminals, running: handle.state.get() === 'running' });
    }
    messages.set([...mergeById(saved.messages, live), ...notes]);
  }

  function note(text, action) {
    notes = [...notes, { id: 'note-' + ++noteCount, role: 'system', text, ...(action && { action }) }];
    render();
  }

  function dropNote(key) {
    notes = notes.filter((n) => n.key !== key);
  }

  async function loadSaved() {
    loading ??= (async () => {
      try {
        const data = await ws.history(id, { limit: LOAD_LIMIT });
        const lines = data.lines ?? [];
        apply(lines, (data.totalLines ?? lines.length) - lines.length);
      } catch (error) {
        note('Could not load saved history: ' + error.message);
      }
    })();
    return loading;
  }

  function apply(lines, start) {
    const parsed = parseSaved(id, lines);
    saved = { ...parsed, start, files: extractFilesFromLines(parsed.lines, ws.cwd(id)) };
    if (parsed.title) title.set(parsed.title);
    if (!handle && parsed.usage) usage.set(parsed.usage);
    hasMore.set(start > 0);
    ws.changed();
    render();
  }

  function joinFailed(message) {
    setStatus('failed');
    dropNote('join-failed');
    notes = [
      ...notes,
      {
        id: 'note-' + ++noteCount,
        key: 'join-failed',
        role: 'system',
        text: 'Could not join the live session: ' + message + '. Showing saved history.',
        action: { label: 'Retry', run: () => join().catch(() => {}) },
      },
    ];
    render();
  }

  function join() {
    joining ??= (async () => {
      setStatus('joining');
      dropNote('join-failed');
      render();
      try {
        bind(await ws.attach(id));
      } catch (error) {
        joinFailed(error.message);
        throw error;
      } finally {
        joining = null;
      }
    })();
    return joining;
  }

  function bind(next) {
    if (handle === next) return;
    unbind();
    id ??= next.id;
    handle = next;
    wanted = true;
    setStatus('live');
    // A join delivers only later updates. Reading saved history after
    // subscribing leaves no gap between the two.
    if (ws.isSaved(id)) {
      loading = null;
      loadSaved();
    }
    off = [
      next.terminals?.subscribe(value => { terminals = value; render(); }),
      next.transcript.subscribe((items) => {
        taken(items);
        render();
      }),
      next.configOptions?.subscribe(configOptions.set),
      next.availableCommands?.subscribe(commands.set),
      next.usage?.subscribe(usage.set),
      ws.onPending(render),
      next.notice.subscribe((text) => text && note(text)),
      next.state.subscribe((state) => {
        if (state === 'disconnected' || state === 'detached') return;
        if (state === 'stopped') {
          session.state = null;
          setStatus('saved');
          unbind();
          ws.stopped(id);
          return;
        }
        const was = session.state;
        session.state = state;
        render();
        if (state === 'idle') liveFiles = extractLiveFiles(live, ws.cwd(id));
        ws.changed();
        if (was && was !== 'idle' && state === 'idle') ws.turnEnded();
      }),
    ];
  }

  function unbind() {
    off.forEach((stop) => stop?.());
    off = [];
    handle = null;
    terminals = undefined;
  }

  async function start(options) {
    setStatus('starting');
    busy.set(true);
    try {
      session.agentId = options.settings?.agentId ?? ws.owner();
      await ws.create(session, options);
    } catch (error) {
      setStatus('new');
      throw error;
    } finally {
      busy.set(false);
    }
  }

  const dropOutbox = (key) => outbox.update((list) => list.filter((m) => m.key !== key));
  const textOf = (item) => (item.content ?? []).map((block) => block.text ?? '').join('');

  // A user_message shows that the agent took a message. ACP v2 lets an agent
  // answer the prompt later, at the end of the turn. Each new user_message
  // takes the oldest sent message with the same text.
  function taken(items) {
    for (const item of items) {
      if (item.sessionUpdate !== 'user_message' || usersSeen.has(item.messageId)) continue;
      const text = textOf(item);
      const entry = get(outbox).find((m) => m.sent && !m.error && m.text === text);
      if (!entry) continue;
      usersSeen.add(item.messageId);
      dropOutbox(entry.key);
    }
  }

  // Resolves once the agent took the message; a failure stays on the entry.
  async function deliver(entry) {
    try {
      const target = await ready(entry.options);
      for (const option of entry.options?.configOptions ?? []) {
        if (
          target.configOptions.get().find((o) => o.configId === option.configId)?.currentValue !==
          option.value
        )
          await target.setConfig(option.configId, option.value);
      }
      for (const item of target.transcript.get())
        if (item.sessionUpdate === 'user_message') usersSeen.add(item.messageId);
      outbox.update((list) => list.map((m) => (m.key === entry.key ? { ...m, sent: true } : m)));
      await target.prompt(entry.text);
      dropOutbox(entry.key);
    } catch (error) {
      // A message the agent already took stays taken.
      outbox.update((list) => list.map((m) => (m.key === entry.key ? { ...m, error: error.message } : m)));
    }
  }

  // The live handle for a prompt: creates or joins the session as needed.
  async function ready(options = {}) {
    if (!id) await (creating ??= start(options).finally(() => (creating = null)));
    if (handle) return handle;
    if (!ws.isLive(id) && !ws.isSaved(id)) throw new Error('Unknown conversation');
    await join();
    return handle;
  }

  const session = {
    messages,
    configOptions,
    commands,
    usage,
    agentId: ws.owner(id),
    status,
    title,
    hasMore,
    busy,
    outbox,
    state: null, // agent activity: 'idle' | 'running' | …; null when not joined
    get id() {
      return id;
    },
    get files() {
      return liveFiles.length ? [...new Set([...liveFiles, ...(saved.files ?? [])])] : saved.files;
    },

    // The page shows this session: load what it can show and join it if live.
    open() {
      wanted = true;
      render();
      if (id && ws.isSaved(id)) loadSaved();
      this.follow();
    },

    // Joins once the session is live, unless the last attempt failed.
    follow() {
      if (wanted && id && !handle && ws.isLive(id) && !joining && phase !== 'failed') join().catch(() => {});
    },

    // A message leaves the composer at once and waits in the outbox until the
    // agent takes it. A new session is created once.
    async submit(text, options, accepted) {
      const entry = { key: 'out-' + ++outboxCount, text, options };
      outbox.update((list) => [...list, entry]);
      accepted?.();
      await deliver(entry);
    },

    // Sends a failed outbox message again.
    async retry(key) {
      const entry = get(outbox).find((m) => m.key === key);
      if (!entry?.error) return;
      const { error: _, ...again } = entry;
      outbox.update((list) => list.map((m) => (m.key === key ? again : m)));
      await deliver(again);
    },

    // Takes a failed outbox message back for editing.
    edit(key) {
      const entry = get(outbox).find((m) => m.key === key);
      if (!entry?.error) return null;
      dropOutbox(key);
      return entry.text;
    },

    async respond(key, allow, opts = {}) {
      const request = ws.pending().find((r) => r.sessionId === id && requestKey(r) === key);
      if (!request || !handle) return note('This question is no longer pending.');
      try {
        if (request.method === 'elicitation/create') {
          if (!allow) return await handle.respond(request.id, { action: 'decline' });
          const content = formQuestions(request)
            ? formContent(request, opts.selections ?? opts.updatedInput?.answers ?? {})
            : (opts.content ?? {});
          return await handle.respond(request.id, { action: 'accept', content });
        }
        const option =
          request.options.find((o) => o.optionId === opts.optionId) ??
          request.options.find((o) => o.kind === (allow ? 'allow_once' : 'reject_once')) ??
          request.options.find((o) => o.kind?.startsWith(allow ? 'allow' : 'reject'));
        if (!option) return note('The agent offered no option for this answer.');
        await handle.respond(request.id, option.optionId);
      } catch (error) {
        note(error.message);
      }
    },

    async control({ event, configId, value, model }) {
      try {
        if (event === 'stop' || event === 'interrupt') {
          if (!ws.isLive(id)) throw new Error('This session is not running here.');
          const target = await ready();
          return await (event === 'stop' ? target.stop() : target.cancel());
        }
        const target = await ready();
        await target.setConfig(configId ?? 'model', value ?? model);
        if (event === 'set_model') note('model → ' + model);
      } catch (error) {
        if (handle) configOptions.set(handle.configOptions.get());
        note(error.message);
      }
    },

    async loadEarlier() {
      if (!id || saved.start <= 0 || earlier) return;
      const offset = Math.max(0, saved.start - BATCH_SIZE);
      earlier = ws
        .history(id, { offset, limit: saved.start - offset })
        .then((data) => apply([...(data.lines ?? []), ...saved.lines], offset))
        .catch((error) => note('Could not load earlier history: ' + error.message))
        .finally(() => (earlier = null));
      return earlier;
    },

    note,

    // Called by the workspace when the host connection changes.
    bind,
    unbind() {
      unbind();
      session.state = null;
      if (phase === 'live') setStatus('joining');
    },
  };

  return session;
}
