// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// createHarnessStatus (doc/dashboard.contract.md "Harness status" and "Fixes after review"):
// SDK calls in parallel, each at most waitMs; the query is always aborted; MCP re-polling;
// get() answers shared within ttlMs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarnessStatus } from './status.js';
import { forAll } from './prop.test.js';

const CALLS = ['accountInfo', 'mcpServerStatus', 'usage'];
const T = '1970-01-01T00:00:01.000Z';

const fetchOnce = (o) => createHarnessStatus({ hostStartedAt: 1, ...o }).get();
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function fakeQuery({ hang = [], fail = [], mcpSeq = [[{ name: 'm', status: 'connected' }]]}) {
  const calls = { aborted: false, usageArgs: [], mcp: 0, queries: 0 };
  const answer = (name, value) => (hang.includes(name) ? new Promise(() => {})
    : fail.includes(name) ? Promise.reject(new Error('x')) : Promise.resolve(value));
  const fn = ({ options } = {}) => {
    const n = ++calls.queries;
    options?.abortController?.signal.addEventListener('abort', () => { calls.aborted = true; });
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: () => Promise.resolve(),
      accountInfo: () => answer('accountInfo', { email: `e${n}` }),
      mcpServerStatus: () => answer('mcpServerStatus', mcpSeq[Math.min(calls.mcp++, mcpSeq.length - 1)]),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (arg) => (calls.usageArgs.push(arg), answer('usage', { rate_limits_available: true, rate_limits: { five_hour: { utilization: 50, resets_at: T } } })),
    };
  };
  return { fn, calls };
}

test('fix: parallel calls, each at most waitMs; a late call counts as failed; query always aborted', async () => {
  await forAll(
    (R) => {
      const hang = CALLS.filter(() => R.bool());
      return { hang, fail: CALLS.filter((c) => !hang.includes(c) && R.bool(0.3)), waitMs: R.pick([30, 60]) };
    },
    async ({ hang, fail, waitMs }) => {
      const { fn, calls } = fakeQuery({ hang, fail });
      const t0 = Date.now();
      const s = await fetchOnce({ queryFn: fn, waitMs, stepMs: 5 });
      const took = Date.now() - t0;
      assert.ok(took < waitMs + 150, `took ${took} ms (calls must run in parallel)`);
      const bad = (c) => hang.includes(c) || fail.includes(c);
      assert.deepEqual(s.login, bad('accountInfo') ? { ok: false, label: 'not logged in' } : { ok: true, label: 'e1' });
      assert.deepEqual(s.mcps.map((m) => m.state), bad('mcpServerStatus') ? [] : ['connected']);
      assert.equal(s.limits === null, bad('usage'));
      assert.equal(calls.aborted, true);
      for (const a of calls.usageArgs) assert.deepEqual(a, { skipBehaviors: true });
    },
    { runs: 40 },
  );
});

test('pending MCP servers are asked again until settled or waitMs ends', async () => {
  await forAll(
    (R) => ({ pendings: R.int(4), final: R.pick(['connected', 'failed', 'pending']), waitMs: R.pick([40, 300]) }),
    async ({ pendings, final, waitMs }) => {
      const pending = [{ name: 'm', status: 'pending' }];
      const mcpSeq = [...Array(pendings).fill(pending), [{ name: 'm', status: final }]];
      const { fn, calls } = fakeQuery({ hang: [], fail: [], mcpSeq });
      const s = await fetchOnce({ queryFn: fn, waitMs, stepMs: 5 });
      // pendings * stepMs is well inside waitMs, so a final answer is always reached.
      assert.deepEqual(s.mcps.map((m) => m.state), [final]);
      if (final === 'pending') assert.ok(calls.mcp >= 2, `asked ${calls.mcp} times`);
      else assert.equal(calls.mcp, pendings + 1);
    },
    { runs: 30 },
  );
});

test('get(): calls within ttlMs of the first share one answer; later calls fetch again', async () => {
  await forAll(
    (R) => ({ burst: R.range(1, 4), late: R.bool(), burst2: R.range(1, 3) }),
    async ({ burst, late, burst2 }) => {
      const { fn, calls } = fakeQuery({});
      const h = createHarnessStatus({ hostStartedAt: 1, ttlMs: 100, queryFn: fn, waitMs: 30, stepMs: 5 });
      const first = await Promise.all(Array.from({ length: burst }, () => h.get()));
      if (late) { await sleep(20); first.push(await h.get()); }
      assert.equal(calls.queries, 1);
      for (const s of first) assert.equal(s.login.label, 'e1');
      await sleep(150);
      const second = await Promise.all(Array.from({ length: burst2 }, () => h.get()));
      assert.equal(calls.queries, 2);
      for (const s of second) assert.equal(s.login.label, 'e2');
    },
    { runs: 10 },
  );
});
