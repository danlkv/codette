// SPDX-License-Identifier: Apache-2.0
import { test as run } from 'node:test';
import assert from 'node:assert/strict';
import { agent, client } from '@agentclientprotocol/sdk/experimental/v2';
import { AcpMultiplexer } from '../../shared/acp/mux.js';
import { CodetteClient } from '../../shared/acp/client.js';
import { initialize, cancelled } from '../../shared/acp/session.js';

const test = (name, fn) => run(name, { timeout: 4000 }, fn);
const cwd = '/project';
const options = [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'no', name: 'Deny', kind: 'reject_once' },
];

function until(value, predicate) {
  if (predicate(value.get())) return Promise.resolve(value.get());
  return new Promise((resolve) => {
    const off = value.subscribe((next) => {
      if (predicate(next)) {
        off();
        resolve(next);
      }
    });
  });
}
const pending = (device, count = 1) => until(device.pending, (requests) => requests.length === count);

async function setup(t, limits = {}) {
  let connection,
    creates = 0,
    starts = 0;
  const calls = [];
  const bothCalled = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  const cancels = [];
  const scripted = agent()
    .onConnect((c) => {
      connection = c;
    })
    .onRequest('initialize', () => {
      starts++;
      return { ...initialize, capabilities: { session: {} } };
    })
    .onRequest('session/new', async ({ client }) => {
      const sessionId = 's' + ++creates;
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'state_update', state: 'running' },
      });
      return { sessionId };
    })
    .onRequest('session/prompt', ({ params, requestId }) => {
      const call = Promise.withResolvers();
      calls.push({ ...call, params, requestId });
      if (calls.length === 2) bothCalled.resolve();
      if (params.prompt[0].text !== 'hold') call.resolve({ messageId: 'sent' });
      return call.promise;
    })
    .onNotification('session/cancel', ({ params }) => {
      cancels.push(params.sessionId);
      interrupted.resolve();
    });
  const mux = new AcpMultiplexer(scripted, { cwd, ...limits });
  t.after(() => mux.close());
  await mux.start();
  const connect = () => new CodetteClient(mux.device(), { cwd, agentId: 'claude' }).start();
  const [a, b] = await Promise.all([connect(), connect()]);
  assert.equal(starts, 1);
  return {
    mux,
    a,
    b,
    connect,
    calls,
    cancels,
    connection,
    bothCalled: bothCalled.promise,
    interrupted: interrupted.promise,
    ask: (sessionId, cancellationSignal) =>
      connection.client.request(
        'session/request_permission',
        { sessionId, title: 'Run tests?', options },
        { cancellationSignal },
      ),
    send: (sessionId, update) => connection.client.notify('session/update', { sessionId, update }),
  };
}

test('M1: simultaneous calls on two devices return to their callers in reverse order', async (t) => {
  const { a, b, calls, bothCalled } = await setup(t);
  const [s, other] = await Promise.all([a.create(), b.create()]);
  const first = s.prompt('hold');
  const second = other.prompt('hold');
  await bothCalled;
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].requestId, calls[1].requestId);
  for (const call of calls.reverse()) call.resolve({ messageId: call.params.sessionId });
  assert.equal((await second).messageId, other.id);
  assert.equal((await first).messageId, s.id);
});

test('M2: late join sees early state and one copy of each message, with sessions isolated', async (t) => {
  const { a, b, send } = await setup(t);
  const s = await a.create();
  const other = await a.create();
  await s.prompt('Hello');
  const chunk = (text) => ({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'm',
    content: { type: 'text', text },
  });
  await send(s.id, chunk('abc'));
  await until(s.transcript, (ms) => ms.length);
  const phone = await b.attach(s.id);
  assert.equal(phone.state.get(), 'running');
  await send(other.id, chunk('private'));
  await send(s.id, chunk('def'));
  await Promise.all([phone, s].map((peer) => until(peer.transcript, (ms) => ms[0]?.content.length === 2)));
  assert.deepEqual(phone.transcript.get(), s.transcript.get());
  assert.deepEqual(
    phone.transcript.get()[0].content.map((c) => c.text),
    ['abc', 'def'],
  );
});

test('M3: laptop disconnects, phone joins and answers, laptop reconnects', async (t) => {
  const { a, b, connect, ask, send } = await setup(t);
  const s = await a.create();
  await s.prompt('Run tests');
  await send(s.id, { sessionUpdate: 'tool_call_update', toolCallId: 'run', title: 'Run tests' });
  await send(s.id, { sessionUpdate: 'tool_call_update', toolCallId: 'run', status: 'pending' });
  const answer = ask(s.id);
  await pending(a);
  a.disconnect();
  const [info] = await b.refresh();
  assert.equal(info.agentId, 'claude');
  const same = await b.attach(info.sessionId);
  const [request] = await pending(b);
  assert.equal(same.transcript.get().length, 1);
  assert.equal(same.transcript.get()[0].title, 'Run tests');
  assert.equal(same.transcript.get()[0].status, 'pending');
  await assert.rejects(same.respond(request.id, 'bogus'), /Unknown option/);
  await same.respond(request.id, 'yes');
  assert.deepEqual(await answer, { outcome: { outcome: 'selected', optionId: 'yes' } });
  const back = await connect();
  await back.attach(s.id);
  assert.deepEqual(back.pending.get(), []);
});

for (const choice of ['yes', 'no']) {
  test('M4: first choice wins and dismisses the other copy: ' + choice, async (t) => {
    const { a, b, ask } = await setup(t);
    const s = await a.create();
    const phone = await b.attach(s.id);
    const answer = ask(s.id);
    const [[left], [right]] = await Promise.all([pending(a), pending(b)]);
    await phone.respond(right.id, choice);
    assert.equal((await answer).outcome.optionId, choice);
    await pending(a, 0);
    await assert.rejects(s.respond(left.id, 'no'), /no longer pending/);
  });
}

test('M4: adapter cancellation only withdraws the affected question', async (t) => {
  const { a, ask } = await setup(t);
  const s = await a.create();
  const controller = new AbortController();
  const first = ask(s.id, controller.signal);
  const second = ask(s.id);
  const [old, current] = await pending(a, 2);
  controller.abort();
  assert.deepEqual(await first, cancelled);
  await pending(a, 1);
  await assert.rejects(s.respond(old.id, 'yes'));
  await s.respond(current.id, 'no');
  assert.equal((await second).outcome.optionId, 'no');
});

test('M5: closing all attachments leaves a question open until explicit interrupt', async (t) => {
  const { a, b, ask, cancels, interrupted } = await setup(t);
  const s = await a.create();
  const answer = ask(s.id);
  await pending(a);
  await s.detach();
  await pending(a, 0);
  await assert.rejects(s.prompt('stale'));
  const phone = await b.attach(s.id);
  await pending(b);
  assert.deepEqual(cancels, []);
  await phone.cancel();
  assert.deepEqual(await answer, cancelled);
  await pending(b, 0);
  await interrupted;
  assert.deepEqual(cancels, [s.id]);
});

test('M6: joining cannot replace the workspace or silently truncate replay', async (t) => {
  const { a, b, mux, send } = await setup(t, { maxReplayBytes: 256 });
  const s = await a.create();
  const raw = client().connect(mux.device());
  await raw.agent.request('initialize', initialize);
  await assert.rejects(
    raw.agent.request('session/resume', { sessionId: s.id, cwd: '/elsewhere' }),
    /workspace/i,
  );
  await assert.rejects(
    raw.agent.request('session/prompt', { sessionId: s.id, prompt: [{ type: 'text', text: 'no' }] }),
    /attached/i,
  );
  await send(s.id, {
    sessionUpdate: 'agent_message',
    messageId: 'm',
    content: [{ type: 'text', text: 'x'.repeat(300) }],
  });
  await until(s.transcript, (ms) => ms.length);
  await assert.rejects(b.attach(s.id), /replay unavailable/i);
  await s.prompt('still works');
});

test('M7: adapter loss disconnects both clients and clears pending requests', async (t) => {
  const { a, b, ask, connection } = await setup(t);
  const s = await a.create();
  const phone = await b.attach(s.id);
  const failed = assert.rejects(ask(s.id));
  await Promise.all([pending(a), pending(b)]);
  connection.close();
  await failed;
  await until(phone.state, (state) => state === 'disconnected');
  assert.deepEqual(a.pending.get(), []);
  assert.deepEqual(b.pending.get(), []);
});

test('M4: two replies in flight still complete one adapter request and leave the next one intact', async (t) => {
  const { a, b, ask } = await setup(t);
  const s = await a.create();
  const phone = await b.attach(s.id);
  const answer = ask(s.id);
  const [[left], [right]] = await Promise.all([pending(a), pending(b)]);
  await Promise.all([s.respond(left.id, 'no'), phone.respond(right.id, 'yes')]);
  assert.ok(['no', 'yes'].includes((await answer).outcome.optionId));
  const next = ask(s.id);
  const [fresh] = await pending(a);
  await pending(b);
  await assert.rejects(s.respond(left.id, 'yes'), /no longer pending/);
  await s.respond(fresh.id, 'no');
  assert.equal((await next).outcome.optionId, 'no');
  await pending(b, 0);
});

test('M6: a client refuses a resume result with no replay marker', async (t) => {
  const incomplete = agent()
    .onRequest('initialize', () => ({ ...initialize, capabilities: { session: {} } }))
    .onRequest('session/resume', () => ({}));
  const device = await new CodetteClient(incomplete, { cwd, agentId: 'claude' }).start();
  t.after(() => device.disconnect());
  await assert.rejects(device.attach('s'), /Incomplete history replay/);
});

const form = {
  mode: 'form',
  message: 'Select colors',
  requestedSchema: {
    type: 'object',
    properties: { colors: { type: 'array', items: { type: 'string', enum: ['red', 'blue'] } } },
    required: ['colors'],
  },
};

test('a form survives disconnect and only reaches subscribers with form support', async (t) => {
  const { a, b, connection, mux, connect } = await setup(t);
  assert.deepEqual((await connection.initialized).request.capabilities.elicitation, { form: {} });
  const s = await a.create();
  let offers = 0;
  const old = client()
    .onRequest('elicitation/create', () => {
      offers++;
      return { action: 'decline' };
    })
    .connect(mux.device());
  await old.agent.request('initialize', { ...initialize, capabilities: {} });
  await old.agent.request('session/resume', { sessionId: s.id, cwd });
  const result = connection.client.request('elicitation/create', { ...form, sessionId: s.id });
  await pending(a);
  a.disconnect();
  const phone = await b.attach(s.id);
  const [request] = await pending(b);
  assert.equal(request.method, 'elicitation/create');
  for (const content of [{}, { colors: 'red' }, { colors: ['green'] }, { colors: ['red', 'red'] }]) {
    await assert.rejects(phone.respond(request.id, { action: 'accept', content }), /Invalid form/);
  }
  const answer = { action: 'accept', content: { colors: ['blue', 'red'] } };
  await phone.respond(request.id, answer);
  assert.deepEqual(await result, answer);
  assert.equal(offers, 0);
  const back = await connect();
  await back.attach(s.id);
  assert.deepEqual(back.pending.get(), []);
});

test('declining a form dismisses its copies and leaves the permission pending', async (t) => {
  const { a, b, connection, ask } = await setup(t);
  const s = await a.create();
  const phone = await b.attach(s.id);
  const permission = ask(s.id);
  const result = connection.client.request('elicitation/create', { ...form, sessionId: s.id });
  const [[, left], [, right]] = await Promise.all([pending(a, 2), pending(b, 2)]);
  await phone.respond(right.id, { action: 'decline' });
  assert.deepEqual(await result, { action: 'decline' });
  await pending(a);
  await assert.rejects(s.respond(left.id, { action: 'decline' }), /no longer pending/);
  const next = connection.client.request('elicitation/create', { ...form, sessionId: s.id });
  await pending(a, 2);
  await s.cancel();
  assert.deepEqual(await next, { action: 'cancel' });
  assert.deepEqual(await permission, cancelled);
  await Promise.all([pending(a, 0), pending(b, 0)]);
});
