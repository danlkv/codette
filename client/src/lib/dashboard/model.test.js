// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Dashboard client model tables (doc/dashboard.contract.md "Client model"):
// constants table and the time-formatting rule lists.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as M from './model.js';

const SEC = 1000, MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const N = 1_000_000_000;
const T = new Date(2026, 0, 7, 15).getTime();

test('table: constants', () => {
  const rows = [
    ['HOUR', HOUR], ['DAY', DAY], ['BIN_HOURS', 4], ['NBINS', 42], ['SLOTS', 8], ['NIGHT_END_HOUR', 8],
    ['OP_MARK', { create: 'A', update: 'M', write: 'W', delete: 'D' }],
    ['TASK_KIND', { subagent: 'agent', bash: 'cmd', watch: 'watch' }],
    ['LIMIT_LABEL', { five_hour: '5h', seven_day: 'week' }],
  ];
  for (const [name, value] of rows) assert.deepEqual(M[name], value, name);
});

test('table: MCP_STATE', () => {
  const rows = [
    // [state, label, dot, rank]
    ['failed', 'failed', 'err', 0],
    ['needs-auth', 'need auth', 'warn', 1],
    ['pending', 'pending', 'pending', 2],
    ['connected', 'connected', 'idle', 3],
    ['disabled', 'disabled', 'off', 4],
  ];
  assert.deepEqual(M.MCP_STATE, Object.fromEntries(rows.map(([s, label, dot, rank]) => [s, { label, dot, rank }])));
});

test('table: relTime', () => {
  const rows = [
    [N + 5 * SEC, 'now'], [N, 'now'], [N - 59 * SEC, 'now'],
    [N - 60 * SEC, '1m ago'], [N - 90 * SEC, '2m ago'], [N - 3599 * SEC, '60m ago'],
    [N - HOUR, '1h ago'], [N - 86399 * SEC, '24h ago'],
    [N - DAY, '1d ago'], [N - 2.5 * DAY, '3d ago'],
  ];
  for (const [ts, want] of rows) assert.equal(M.relTime(ts, N), want, String(N - ts));
});

test('table: uptime', () => {
  const rows = [
    [-5, '0m'], [MIN - 1, '0m'], [59 * MIN, '59m'], [HOUR, '1h 0m'], [3 * HOUR + 5 * MIN, '3h 5m'],
    [DAY + 5 * MIN, '1d 0h'], [2 * DAY + 4 * HOUR + 59 * MIN, '2d 4h'],
  ];
  for (const [ms, want] of rows) assert.equal(M.uptime(ms), want, String(ms));
});

test('table: labels (colors, counts, push, MCP and limit labels, dates)', () => {
  const md = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const rows = [
    // [function, args, expected]
    [M.slotColor, [1], 'var(--s1)'], [M.slotColor, [8], 'var(--s8)'], [M.slotColor, [0], 'var(--s-other)'], [M.slotColor, [undefined], 'var(--s-other)'],
    [M.plural, [0, 'file'], '0 files'], [M.plural, [1, 'file'], '1 file'], [M.plural, [2, 'push', 'pushes'], '2 pushes'],
    [M.factsText, [{ files: [{ path: '/r/f', operation: 'write' }] }], '1 file · 0 pushes'],
    [M.factsText, [{ files: [], pushes: [{ status: 'succeeded' }] }], '0 files · 1 push'],
    [M.pushTarget, [{ remote: 'o', branch: 'b' }], 'o → b'], [M.pushTarget, [{}], '? → ?'],
    [M.pushTarget, [{ remote: 'o', branch: null, tag: 't' }], 'o → tag t'],
    [M.pushStatus, [{ status: 'up_to_date' }], 'up to date'], [M.pushStatus, [{ status: 'dry_run' }], 'dry run'],
    [M.mcpLook, ['needs-auth'], { label: 'need auth', dot: 'warn', rank: 1 }],
    [M.mcpLook, ['zz'], { label: 'zz', dot: 'off', rank: Infinity }],
    [M.limitLabel, ['five_hour'], '5h'], [M.limitLabel, ['seven_day'], 'week'], [M.limitLabel, ['zz'], 'zz'],
    [M.exactTime, [T], new Date(T).toLocaleString()],
    [M.fullDate, [T], new Date(T).toLocaleDateString(undefined, { dateStyle: 'full' })],
    [M.weekday, [T], new Date(T).toLocaleDateString(undefined, { weekday: 'short' })],
    [M.rangeLabel, [new Date(2026, 0, 4).getTime(), new Date(2026, 0, 11).getTime()], `${md(new Date(2026, 0, 4))} – ${md(new Date(2026, 0, 10))}`],
    [M.binLabel, [[T, T + 4 * HOUR], 0], `${new Date(T).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} – ${new Date(T + 4 * HOUR).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`],
  ];
  for (const [fn, args, want] of rows) assert.deepEqual(fn(...args), want, `${fn.name}(${JSON.stringify(args)})`);
});
