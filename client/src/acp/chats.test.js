// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writable, get } from 'svelte/store';
import { createChats } from './chats.js';

const box = (value) => {
  const store = writable(value);
  return { ...store, get: () => get(store) };
};
const later = () => Promise.withResolvers();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const textOf = (session) =>
  get(session.messages)
    .map((m) => m.text)
    .filter(Boolean);

const reply = (text) => ({
  sessionUpdate: 'agent_message',
  messageId: text,
  content: [{ type: 'text', text }],
});
const savedLine = (text, id = text) =>
  JSON.stringify({
    type: 'assistant',
    message: { id, role: 'assistant', content: [{ type: 'text', text }] },
  });

// A host whose attach and create wait until the test lets them finish.
function fakeHost() {
  const host = {
    status: box('connected'),
    sessions: box([]),
    pending: box([]),
    response: reply('live'),
    prompts: [],
    created: 0,
    gate: null,
    handle(id, items = []) {
      const handle = {
        id,
        state: box('idle'),
        transcript: box(items),
        notice: box(null),
        prompt: async (text) => {
          host.prompts.push([id, text]);
          return host.onPrompt?.(text, handle);
        },
        cancel() {},
        respond() {},
      };
      return handle;
    },
    async attach(id) {
      await host.gate?.promise;
      return host.handle(id, [host.response]);
    },
    async create() {
      await host.gate?.promise;
      const handle = host.handle('s' + ++host.created);
      host.sessions.update((list) => [...list, { sessionId: handle.id }]);
      return handle;
    },
    close() {},
  };
  return host;
}

function setup({ saved = [], live = [], history } = {}) {
  const host = fakeHost();
  host.sessions.set(live.map((sessionId) => ({ sessionId })));
  const chats = createChats({
    api: {
      sessions: async () => {
        const active = host.sessions.get().map((s) => s.sessionId);
        return {
          sessions: [...new Set([...saved, ...active])].map((id) => ({
            id,
            agentState: active.includes(id) ? 'idle' : null,
            saved: saved.includes(id),
          })),
        };
      },
      history: history ?? (async () => ({ lines: [savedLine('saved')], totalLines: 1 })),
    },
    connect: () => host,
    pollMs: 60000,
  });
  return { host, chats };
}

test('get returns one session object per id', async () => {
  const { chats } = setup({ saved: ['a'] });
  await chats.start();
  assert.equal(chats.get('a'), chats.get('a'));
  chats.close();
});

test('opening a saved session shows its history and starts no agent', async () => {
  let connects = 0;
  const chats = createChats({
    api: {
      sessions: async () => ({ sessions: [{ id: 'a' }] }),
      history: async () => ({ lines: [savedLine('saved')] }),
    },
    connect: () => connects++,
    pollMs: 60000,
  });
  await chats.start();
  const session = chats.get('a');
  session.open();
  await tick();
  assert.deepEqual(textOf(session), ['saved']);
  assert.equal(connects, 0);
  chats.close();
});

test('saved and live history show each message once, live version in saved order', async () => {
  const response = later();
  const { host, chats } = setup({ saved: ['a'], live: ['a'], history: () => response.promise });
  host.response = { ...reply('complete'), messageId: 'm' };
  await chats.start();
  const session = chats.get('a');
  session.open();
  await tick();
  assert.deepEqual(textOf(session), ['complete']);
  response.resolve({ lines: [savedLine('earlier'), savedLine('partial', 'm'), savedLine('after')], totalLines: 3 });
  await tick();
  assert.deepEqual(textOf(session), ['earlier', 'complete', 'after']);
  chats.close();
});

test('a session joins when it becomes live while open', async () => {
  const { host, chats } = setup({ saved: ['a'], live: ['other'] });
  await chats.start();
  const session = chats.get('a');
  session.open();
  await tick();
  assert.deepEqual(textOf(session), ['saved']);
  host.sessions.set([{ sessionId: 'a' }]);
  await chats.refresh();
  await tick();
  assert.deepEqual(textOf(session), ['saved', 'live']);
  chats.close();
});

test('submissions to a new session create it once and arrive in order', async () => {
  const { host, chats } = setup();
  await chats.start();
  const draft = chats.draft();
  await Promise.all([draft.submit('one'), draft.submit('two')]);
  assert.equal(host.created, 1);
  assert.deepEqual(host.prompts, [
    ['s1', 'one'],
    ['s1', 'two'],
  ]);
  assert.equal(chats.get('s1'), draft);
  chats.close();
});

test('a submission completes against its own session after the page moved on', async () => {
  const { host, chats } = setup({ saved: ['a'] });
  await chats.start();
  host.gate = later();
  const created = [];
  chats.onCreated((session) => created.push(session));
  const draft = chats.draft();
  const sent = draft.submit('hello');
  const other = chats.get('a');
  other.open();
  host.gate.resolve();
  await sent;
  assert.deepEqual(created, [draft]);
  assert.deepEqual(host.prompts, [['s1', 'hello']]);
  assert.deepEqual(textOf(other), ['saved']);
  chats.close();
});

test('sending to a saved session attaches it automatically', async () => {
  const { host, chats } = setup({ saved: ['a'] });
  await chats.start();
  const session = chats.get('a');
  session.open();
  await session.submit('hi');
  assert.deepEqual(host.prompts, [['a', 'hi']]);
  assert.deepEqual(textOf(session), ['saved', 'live']);
  chats.close();
});

test('auto-selecting the first published session observes the draft across reconnects', async (t) => {
  const { host, chats } = setup();
  t.after(() => chats.close());
  await chats.start();
  let shown;
  const stop = chats.sessions.subscribe((list) => {
    if (list.length && !shown) shown = chats.get(list[0].id);
  });
  t.after(stop);
  const draft = chats.draft();
  await draft.submit('hello');
  assert.equal(shown, draft);
  host.status.set('disconnected');
  host.response = reply('after reconnect');
  host.status.set('connected');
  await tick();
  assert.deepEqual(textOf(shown), ['after reconnect']);
});

// The agent takes a mid-turn message only at its next step. Until then the
// message waits in the outbox, below everything the agent has streamed.
test('a sent message waits in the outbox until the agent takes it', async () => {
  const { host, chats } = setup({ live: ['a'] });
  const taken = new Map();
  host.onPrompt = (text, handle) => {
    const step = later();
    taken.set(text, () => {
      handle.transcript.update((items) => [
        ...items,
        { sessionUpdate: 'user_message', messageId: text, content: [{ type: 'text', text }] },
      ]);
      step.resolve({ messageId: text });
    });
    return step.promise;
  };
  await chats.start();
  const session = chats.get('a');
  session.open();
  await tick();
  let cleared = 0;
  session.submit('one', {}, () => cleared++);
  session.submit('two', {}, () => cleared++);
  await tick();
  const outbox = () => get(session.outbox).map((m) => [m.text, m.error ?? null]);
  assert.equal(cleared, 2);
  assert.deepEqual(outbox(), [['one', null], ['two', null]]);
  assert.deepEqual(textOf(session), ['live']);
  taken.get('one')();
  await tick();
  assert.deepEqual(outbox(), [['two', null]]);
  assert.deepEqual(textOf(session), ['live', 'one']);
  taken.get('two')();
  await tick();
  assert.deepEqual(outbox(), []);
  assert.deepEqual(textOf(session), ['live', 'one', 'two']);
  chats.close();
});

test('a message the agent refuses stays in the outbox to retry or edit', async () => {
  const { host, chats } = setup({ live: ['a'] });
  let refuse = true;
  host.onPrompt = async () => {
    if (refuse) throw new Error('offline');
  };
  await chats.start();
  const session = chats.get('a');
  session.open();
  await tick();
  session.submit('one', {});
  session.submit('two', {});
  await tick();
  const outbox = () => get(session.outbox).map((m) => [m.text, m.error ?? null]);
  assert.deepEqual(outbox(), [['one', 'offline'], ['two', 'offline']]);
  refuse = false;
  const [first, second] = get(session.outbox);
  await session.retry(first.key);
  assert.deepEqual(outbox(), [['two', 'offline']]);
  assert.equal(session.edit(second.key), 'two');
  assert.deepEqual(outbox(), []);
  assert.deepEqual(host.prompts.map(([, text]) => text), ['one', 'two', 'one']);
  chats.close();
});

// ACP v2 lets an agent answer the prompt at the end of the turn. The
// message's user_message already shows that the agent took it.
test('a message leaves the outbox when its user_message arrives', async () => {
  const { host, chats } = setup({ live: ['a'] });
  const turn = later();
  host.onPrompt = (text, handle) => {
    handle.transcript.update((items) => [
      ...items,
      { sessionUpdate: 'user_message', messageId: 'u1', content: [{ type: 'text', text }] },
    ]);
    return turn.promise;
  };
  await chats.start();
  const session = chats.get('a');
  session.open();
  await tick();
  session.submit('one', {});
  await tick();
  assert.deepEqual(get(session.outbox), []);
  assert.deepEqual(textOf(session), ['live', 'one']);
  turn.reject(new Error('connection closed'));
  await tick();
  assert.deepEqual(get(session.outbox), []);
  chats.close();
});
