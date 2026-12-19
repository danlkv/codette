// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Harness status: toHarnessStatus mapping and fetchHarnessStatus polling
// (doc/dashboard.contract.md "Harness status").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toHarnessStatus, fetchHarnessStatus } from './status.js';

const T = '1970-01-01T00:00:01.000Z';   // resets_at as given by the SDK
const T_MS = 1000;
const to = (o) => toHarnessStatus({ hostStartedAt: 1, account: null, mcps: [], usage: null, ...o });
const byName = (xs) => Object.fromEntries(xs.map((x) => [x.name, x]));
/** SDK usage response with the given rate-limit windows. */
const rl = (windows, available = true) => ({ rate_limits_available: available, rate_limits: windows });

test('hostStartedAt is passed through', () => assert.equal(to({}).hostStartedAt, 1));

// ---- login ----

test('login from email', () => assert.deepEqual(to({ account: { email: 'e' } }).login, { ok: true, label: 'e' }));
test('login label prefers email over apiProvider', () => {
  assert.deepEqual(to({ account: { email: 'e', apiProvider: 'p' } }).login, { ok: true, label: 'e' });
});
test('login from apiProvider', () => assert.deepEqual(to({ account: { apiProvider: 'p' } }).login, { ok: true, label: 'p' }));
test('account without email or apiProvider -> not logged in', () => {
  assert.deepEqual(to({ account: {} }).login, { ok: false, label: 'not logged in' });
});
test('no account -> not logged in', () => {
  assert.deepEqual(to({ account: null }).login, { ok: false, label: 'not logged in' });
});

// ---- limits ----

test('limit names: five_hour -> 5h, seven_day -> week, others keep their key', () => {
  const w = { utilization: 50, resets_at: T };
  const got = to({ usage: rl({ five_hour: w, seven_day: w, z: w }) }).limits;
  assert.deepEqual(got.map((l) => l.name), ['5h', 'week', 'z']);
});

test('used = utilization / 100, including 0 and 100', () => {
  const got = byName(to({ usage: rl({
    a: { utilization: 0, resets_at: T },
    b: { utilization: 50, resets_at: T },
    c: { utilization: 100, resets_at: T },
  }) }).limits);
  assert.equal(got.a.used, 0);
  assert.equal(got.b.used, 0.5);
  assert.equal(got.c.used, 1);
});

test('resetsAt is resets_at as epoch ms', () => {
  const [l] = to({ usage: rl({ a: { utilization: 1, resets_at: T } }) }).limits;
  assert.equal(l.resetsAt, T_MS);
});

test('limits keep the SDK key order', () => {
  const w = { utilization: 1, resets_at: T };
  assert.deepEqual(to({ usage: rl({ z: w, a: w, m: w }) }).limits.map((l) => l.name), ['z', 'a', 'm']);
});

test('entries without utilization or resets_at are skipped', () => {
  const got = to({ usage: rl({
    a: { utilization: 1, resets_at: T },
    b: { resets_at: T },
    c: { utilization: 1 },
    d: { utilization: null, resets_at: T },
    e: { utilization: 1, resets_at: null },
    f: null,
  }) }).limits;
  assert.deepEqual(got.map((l) => l.name), ['a']);
});

test('no entries left -> limits null', () => {
  assert.equal(to({ usage: rl({ a: { utilization: 1 } }) }).limits, null);
  assert.equal(to({ usage: rl({}) }).limits, null);
});

test('usage null -> limits null', () => assert.equal(to({ usage: null }).limits, null));

test('rate_limits_available false -> limits null', () => {
  assert.equal(to({ usage: rl({ a: { utilization: 1, resets_at: T } }, false) }).limits, null);
});

test('rate_limits null -> limits null', () => assert.equal(to({ usage: rl(null) }).limits, null));

// ---- MCP states ----

test('MCP states map; needs-auth -> needs auth', () => {
  const states = ['connected', 'failed', 'needs-auth', 'pending', 'disabled'];
  const got = to({ mcps: states.map((s, i) => ({ name: `m${i}`, status: s })) }).mcps;
  assert.deepEqual(got.map((m) => [m.name, m.state]), [
    ['m0', 'connected'], ['m1', 'failed'], ['m2', 'needs auth'], ['m3', 'pending'], ['m4', 'disabled'],
  ]);
});

test('MCP error is kept', () => {
  const [m] = to({ mcps: [{ name: 'm', status: 'failed', error: 'x' }] }).mcps;
  assert.equal(m.error, 'x');
});

test('MCP error is null when absent', () => {
  const [m] = to({ mcps: [{ name: 'm', status: 'connected' }] }).mcps;
  assert.equal(m.error, null);
});

// ---- fetchHarnessStatus ----

/**
 * Fake SDK query. `mcpSeq` is the list of mcpServerStatus() results in call order;
 * the last one repeats. `fail` names methods that reject.
 */
function fakeQuery({ mcpSeq = [[]], fail = [], account = { email: 'e' },
  usage = rl({ five_hour: { utilization: 50, resets_at: T } }) } = {}) {
  const calls = { queries: 0, mcp: 0, account: 0, usageArgs: [], aborted: false };
  const fn = ({ options } = {}) => {
    calls.queries++;
    options?.abortController?.signal.addEventListener('abort', () => { calls.aborted = true; });
    const reply = (name, value) => (fail.includes(name) ? Promise.reject(new Error('x')) : Promise.resolve(value));
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt() { return Promise.resolve(); },
      accountInfo: () => { calls.account++; return reply('accountInfo', account); },
      mcpServerStatus: () => {
        const r = mcpSeq[Math.min(calls.mcp, mcpSeq.length - 1)];
        calls.mcp++;
        return reply('mcpServerStatus', r);
      },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (arg) => {
        calls.usageArgs.push(arg);
        return reply('usage', usage);
      },
    };
  };
  return { fn, calls };
}

const fetch = (fn, o = {}) => fetchHarnessStatus({ hostStartedAt: 1, queryFn: fn, waitMs: 200, stepMs: 5, ...o });

test('fetch maps all three SDK calls and passes skipBehaviors to usage', async () => {
  const { fn, calls } = fakeQuery({ mcpSeq: [[{ name: 'm', status: 'connected' }]] });
  const s = await fetch(fn);
  assert.equal(s.hostStartedAt, 1);
  assert.deepEqual(s.login, { ok: true, label: 'e' });
  assert.deepEqual(s.limits.map((l) => [l.name, l.used]), [['5h', 0.5]]);
  assert.deepEqual(s.mcps.map((m) => [m.name, m.state]), [['m', 'connected']]);
  assert.deepEqual(calls.usageArgs[0], { skipBehaviors: true });
});

test('no pending server -> MCP status asked once', async () => {
  const { fn, calls } = fakeQuery({ mcpSeq: [[{ name: 'm', status: 'failed' }]] });
  await fetch(fn);
  assert.equal(calls.mcp, 1);
});

test('pending server -> asked again until settled', async () => {
  const pending = [{ name: 'm', status: 'pending' }];
  const { fn, calls } = fakeQuery({ mcpSeq: [pending, pending, [{ name: 'm', status: 'connected' }]] });
  const s = await fetch(fn);
  assert.equal(calls.mcp, 3);
  assert.deepEqual(s.mcps.map((m) => m.state), ['connected']);
  assert.equal(calls.account, 1);
  assert.equal(calls.usageArgs.length, 1);
});

test('pending never settles -> stops after waitMs and reports pending', async () => {
  const { fn, calls } = fakeQuery({ mcpSeq: [[{ name: 'm', status: 'pending' }]] });
  const t0 = Date.now();
  const s = await fetch(fn, { waitMs: 50, stepMs: 10 });
  const took = Date.now() - t0;
  assert.ok(took >= 40 && took < 1000, `took ${took} ms`);
  assert.ok(calls.mcp >= 2 && calls.mcp <= 50 / 10 + 2, `calls ${calls.mcp}`);
  assert.deepEqual(s.mcps.map((m) => m.state), ['pending']);
});

test('accountInfo failing -> not logged in; others unaffected', async () => {
  const { fn } = fakeQuery({ fail: ['accountInfo'], mcpSeq: [[{ name: 'm', status: 'connected' }]] });
  const s = await fetch(fn);
  assert.deepEqual(s.login, { ok: false, label: 'not logged in' });
  assert.equal(s.limits.length, 1);
  assert.equal(s.mcps.length, 1);
});

test('usage failing -> limits null; others unaffected', async () => {
  const { fn } = fakeQuery({ fail: ['usage'], mcpSeq: [[{ name: 'm', status: 'connected' }]] });
  const s = await fetch(fn);
  assert.equal(s.limits, null);
  assert.equal(s.login.ok, true);
  assert.equal(s.mcps.length, 1);
});

test('mcpServerStatus failing -> login and limits unaffected', async () => {
  const { fn } = fakeQuery({ fail: ['mcpServerStatus'] });
  const s = await fetch(fn);
  assert.deepEqual(s.mcps, []);
  assert.equal(s.login.ok, true);
  assert.equal(s.limits.length, 1);
});

test('all calls failing -> still resolves', async () => {
  const { fn } = fakeQuery({ fail: ['accountInfo', 'mcpServerStatus', 'usage'] });
  const s = await fetch(fn);
  assert.deepEqual(s.login, { ok: false, label: 'not logged in' });
  assert.equal(s.limits, null);
  assert.deepEqual(s.mcps, []);
});

test('the query is aborted afterwards', async () => {
  const { fn, calls } = fakeQuery();
  await fetch(fn);
  assert.equal(calls.aborted, true);
});

test('the query is aborted after failures too', async () => {
  const { fn, calls } = fakeQuery({ fail: ['accountInfo', 'mcpServerStatus', 'usage'] });
  await fetch(fn);
  assert.equal(calls.aborted, true);
});
