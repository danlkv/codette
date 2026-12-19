// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// fetchHarnessStatus timeout fix (doc/dashboard.contract.md "Fixes after review"):
// each SDK call gets at most waitMs; one that does not answer counts as failed;
// the query is always aborted. Checked over every subset of hanging calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchHarnessStatus } from './status.js';
import { forAll } from './prop.test.js';

const CALLS = ['accountInfo', 'mcpServerStatus', 'usage'];
const T = '1970-01-01T00:00:01.000Z';

function fakeQuery({ hang, fail }) {
  const calls = { aborted: false };
  const answer = (name, value) => (hang.includes(name) ? new Promise(() => {})
    : fail.includes(name) ? Promise.reject(new Error('x')) : Promise.resolve(value));
  const fn = ({ options } = {}) => {
    options?.abortController?.signal.addEventListener('abort', () => { calls.aborted = true; });
    return {
      async *[Symbol.asyncIterator]() {},
      interrupt: () => Promise.resolve(),
      accountInfo: () => answer('accountInfo', { email: 'e' }),
      mcpServerStatus: () => answer('mcpServerStatus', [{ name: 'm', status: 'connected' }]),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
        answer('usage', { rate_limits_available: true, rate_limits: { five_hour: { utilization: 50, resets_at: T } } }),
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
      const s = await fetchHarnessStatus({ hostStartedAt: 1, queryFn: fn, waitMs, stepMs: 5 });
      const took = Date.now() - t0;
      assert.ok(took < waitMs + 150, `took ${took} ms (calls must run in parallel)`);
      const bad = (c) => hang.includes(c) || fail.includes(c);
      assert.deepEqual(s.login, bad('accountInfo') ? { ok: false, label: 'not logged in' } : { ok: true, label: 'e' });
      assert.deepEqual(s.mcps.map((m) => m.state), bad('mcpServerStatus') ? [] : ['connected']);
      assert.equal(s.limits === null, bad('usage'));
      assert.equal(calls.aborted, true);
    },
    { runs: 40 },
  );
});
