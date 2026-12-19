// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// toHarnessStatus: contract "Harness status" mapping (login, limits, MCP states).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toHarnessStatus } from './status.js';

const T = '1970-01-01T00:00:01.000Z';
const w = (utilization, resets_at = T) => ({ utilization, resets_at });
const rl = (rate_limits, rate_limits_available = true) => ({ rate_limits_available, rate_limits });

test('table: harness status mapping', () => {
  const rows = [
    // [input, expected fields]
    [{}, { hostStartedAt: 1, login: { ok: false, label: 'not logged in' }, limits: null, mcps: [] }],
    [{ account: { email: 'e' } }, { login: { ok: true, label: 'e' } }],
    [{ account: { apiProvider: 'p' } }, { login: { ok: true, label: 'p' } }],
    [{ account: { email: 'e', apiProvider: 'p' } }, { login: { ok: true, label: 'e' } }],
    [{ account: {} }, { login: { ok: false, label: 'not logged in' } }],
    [{ usage: rl({ z: w(0), five_hour: w(50), seven_day: w(100) }) },
      { limits: [{ name: 'z', used: 0, resetsAt: 1000 }, { name: 'five_hour', used: 0.5, resetsAt: 1000 }, { name: 'seven_day', used: 1, resetsAt: 1000 }] }],
    [{ usage: rl({ a: w(1), b: { resets_at: T }, c: { utilization: 1 }, d: w(null), e: w(1, null), f: null }) },
      { limits: [{ name: 'a', used: 0.01, resetsAt: 1000 }] }],
    [{ usage: rl({ a: { utilization: 1 } }) }, { limits: null }],
    [{ usage: rl({ a: w(1) }, false) }, { limits: null }],
    [{ usage: rl(null) }, { limits: null }],
    [{ usage: null }, { limits: null }],
    [{ mcps: ['connected', 'failed', 'needs-auth', 'pending', 'disabled'].map((status, i) => ({ name: `m${i}`, status })) },
      { mcps: [['m0', 'connected'], ['m1', 'failed'], ['m2', 'needs-auth'], ['m3', 'pending'], ['m4', 'disabled']].map(([name, state]) => ({ name, state, error: null })) }],
    [{ mcps: [{ name: 'm', status: 'failed', error: 'x' }] }, { mcps: [{ name: 'm', state: 'failed', error: 'x' }] }],
  ];
  for (const [input, want] of rows) {
    const got = toHarnessStatus({ hostStartedAt: 1, account: null, mcps: [], usage: null, ...input });
    for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k], v, `${JSON.stringify(input)} ${k}`);
  }
});
