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
    ['MCP_STATES', ['failed', 'needs auth', 'pending', 'connected', 'disabled']],
    ['MCP_DOT', { connected: 'idle', 'needs auth': 'warn', pending: 'pending', failed: 'err', disabled: 'off' }],
  ];
  for (const [name, value] of rows) assert.deepEqual(M[name], value, name);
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

test('table: relUntil', () => {
  const rows = [
    [N - 5 * SEC, 'in 1m'], [N + 30 * SEC, 'in 1m'], [N + 90 * SEC, 'in 2m'], [N + 3599 * SEC, 'in 60m'],
    [N + HOUR, 'in 1h'], [N + 86399 * SEC, 'in 24h'], [N + DAY, 'in 1d'], [N + 2.5 * DAY, 'in 3d'],
  ];
  for (const [ts, want] of rows) assert.equal(M.relUntil(ts, N), want, String(ts - N));
});

test('table: uptime', () => {
  const rows = [
    [-5, '0m'], [MIN - 1, '0m'], [59 * MIN, '59m'], [HOUR, '1h 0m'], [3 * HOUR + 5 * MIN, '3h 5m'],
    [DAY + 5 * MIN, '1d 0h'], [2 * DAY + 4 * HOUR + 59 * MIN, '2d 4h'],
  ];
  for (const [ms, want] of rows) assert.equal(M.uptime(ms), want, String(ms));
});

test('table: labels (colors, counts, push and MCP labels, dates)', () => {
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
    [M.mcpStateLabel, ['needs auth'], 'need auth'], [M.mcpStateLabel, ['failed'], 'failed'],
    [M.exactTime, [T], new Date(T).toLocaleString()],
    [M.fullDate, [T], new Date(T).toLocaleDateString(undefined, { dateStyle: 'full' })],
    [M.weekday, [T], new Date(T).toLocaleDateString(undefined, { weekday: 'short' })],
    [M.rangeLabel, [new Date(2026, 0, 4).getTime(), new Date(2026, 0, 11).getTime()], `${md(new Date(2026, 0, 4))} – ${md(new Date(2026, 0, 10))}`],
    [M.binLabel, [[T, T + 4 * HOUR], 0], `${new Date(T).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} – ${new Date(T + 4 * HOUR).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`],
  ];
  for (const [fn, args, want] of rows) assert.equal(fn(...args), want, `${fn.name}(${JSON.stringify(args)})`);
});
