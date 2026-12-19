// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Dashboard client model: pure functions behind the dashboard UI
// (doc/dashboard.contract.md "Client model", doc/dashboard.spec.md "UI").
// Calendar tests use a fixed time zone with daylight saving time; locale strings are
// compared against the same Intl call.

process.env.TZ = 'America/New_York';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as M from './model.js';

const { HOUR, DAY } = { HOUR: 3600000, DAY: 86400000 };
const MIN = 60000;
const SEC = 1000;
/** Local wall-clock time, month 1-based. */
const L = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

// ---- constants ----

test('constants', () => {
  assert.equal(M.HOUR, HOUR);
  assert.equal(M.DAY, DAY);
  assert.equal(M.BIN_HOURS, 4);
  assert.equal(M.NBINS, 42);
  assert.equal(M.SLOTS, 8);
  assert.equal(M.NIGHT_END_HOUR, 8);
  assert.deepEqual(M.OP_MARK, { create: 'A', update: 'M', write: 'W', delete: 'D' });
  assert.deepEqual(M.TASK_KIND, { subagent: 'agent', bash: 'cmd', watch: 'watch' });
  assert.deepEqual(M.MCP_STATES, ['failed', 'needs auth', 'pending', 'connected', 'disabled']);
  assert.deepEqual(M.MCP_DOT,
    { connected: 'idle', 'needs auth': 'warn', pending: 'pending', failed: 'err', disabled: 'off' });
});

// ---- colors ----

test('slotColor: truthy slot -> var(--s<slot>), else var(--s-other)', () => {
  assert.equal(M.slotColor(1), 'var(--s1)');
  assert.equal(M.slotColor(8), 'var(--s8)');
  for (const s of [0, null, undefined]) assert.equal(M.slotColor(s), 'var(--s-other)');
});

test('activitySpans: start = min(first hour, lastAt), end = lastAt, input order', () => {
  assert.deepEqual(M.activitySpans([
    { id: 'a', lastAt: 30, hours: [[10, 1], [20, 2]] },
    { id: 'b', lastAt: 30, hours: [] },
    { id: 'c', lastAt: 30 },
    { id: 'd', lastAt: 30, hours: [[40, 1]] },
  ]), [
    { id: 'a', start: 10, end: 30 },
    { id: 'b', start: 30, end: 30 },
    { id: 'c', start: 30, end: 30 },
    { id: 'd', start: 30, end: 30 },
  ]);
});

const entries = (m) => Object.fromEntries([...m].sort());
const span = (id, start, end = start) => ({ id, start, end });

test('assignColors: empty input -> empty map', () => {
  assert.equal(M.assignColors([]).size, 0);
});

test('assignColors: overlapping chats get slots 1, 2, ... oldest first', () => {
  const got = M.assignColors([span('b', 1), span('a', 0)]);
  assert.deepEqual(entries(got), { a: 1, b: 2 });
});

test('assignColors: equal start ties by id string ascending', () => {
  assert.deepEqual(entries(M.assignColors([span('b', 0), span('a', 0)])), { a: 1, b: 2 });
  assert.deepEqual(entries(M.assignColors([span('b', 0), span('10', 0)])), { 10: 1, b: 2 });
});

test('assignColors: slot reused exactly when holder end <= start - gap', () => {
  const one = { slots: 1 };
  assert.deepEqual(entries(M.assignColors([span('a', 0), span('b', 7 * DAY)], one)), { a: 1, b: 1 });
  assert.deepEqual(entries(M.assignColors([span('a', 0), span('b', 7 * DAY - 1)], one)), { a: 1 });
});

test('assignColors: no free slot -> no entry', () => {
  assert.deepEqual(entries(M.assignColors([span('a', 0, 9), span('b', 1)], { slots: 1 })), { a: 1 });
});

test('assignColors: gap option', () => {
  const got = M.assignColors([span('a', 0, 5), span('b', 5)], { slots: 1, gap: 0 });
  assert.deepEqual(entries(got), { a: 1, b: 1 });
});

test('assignColors: never-used slot preferred over a reusable one', () => {
  const got = M.assignColors([span('a', 0), span('b', 8 * DAY)], { slots: 2 });
  assert.deepEqual(entries(got), { a: 1, b: 2 });
});

test('assignColors: among free slots the earliest-ended holder is replaced', () => {
  // a ends 0 (slot 1), b ends 8D (slot 2); c at 20D: both free, slot 1 ended earlier.
  const got = M.assignColors([span('a', 0), span('b', 8 * DAY), span('c', 20 * DAY)], { slots: 2 });
  assert.deepEqual(entries(got), { a: 1, b: 2, c: 1 });
  // Slot 2's holder ended earlier -> slot 2.
  const got2 = M.assignColors([span('a', 0, DAY), span('b', 0), span('c', 8 * DAY)], { slots: 2 });
  assert.deepEqual(entries(got2), { a: 1, b: 2, c: 2 });
});

test('assignColors: equal end times tie to the lowest slot', () => {
  const got = M.assignColors([span('a', 0), span('b', 0), span('c', 7 * DAY)], { slots: 2 });
  assert.deepEqual(entries(got), { a: 1, b: 2, c: 1 });
});

test('assignColors: default slots = 8', () => {
  const chats = Array.from({ length: 9 }, (_, i) => span(`c${i}`, i));
  const got = M.assignColors(chats);
  assert.equal(got.size, 8);
  assert.ok(!got.has('c8'));
  assert.deepEqual([...got.values()].sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8]);
});

/** Deterministic PRNG (mulberry32). */
function rng(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomChats(r, n) {
  return Array.from({ length: n }, (_, i) => {
    const start = Math.floor(r() * 60) * DAY + Math.floor(r() * 4) * HOUR;
    return span(`c${i}`, start, start + Math.floor(r() * 10) * DAY);
  });
}

test('property: adding a chat newer than all others never changes existing colors', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const chats = randomChats(r, 1 + Math.floor(r() * 30));
    const before = M.assignColors(chats);
    const last = Math.max(...chats.map((c) => c.start));
    const extra = span('n', last + 1 + Math.floor(r() * 10) * DAY, last + 20 * DAY);
    const after = M.assignColors([...chats, extra]);
    for (const [id, slot] of before) assert.equal(after.get(id), slot, `seed ${seed} id ${id}`);
    for (const c of chats) assert.equal(after.has(c.id), before.has(c.id), `seed ${seed} id ${c.id}`);
  }
});

test('property: chats sharing a slot are at least 7 days apart (no repeat in a 7-day window)', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const chats = randomChats(r, 1 + Math.floor(r() * 40));
    const got = M.assignColors(chats);
    for (const [id, slot] of got) assert.ok(slot >= 1 && slot <= 8, `seed ${seed} ${id}`);
    const held = chats.filter((c) => got.has(c.id))
      .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    for (let i = 0; i < held.length; i++) {
      for (let j = i + 1; j < held.length; j++) {
        if (got.get(held[i].id) !== got.get(held[j].id)) continue;
        assert.ok(held[i].end <= held[j].start - 7 * DAY,
          `seed ${seed}: ${held[i].id} and ${held[j].id} share slot ${got.get(held[i].id)}`);
      }
    }
  }
});

// ---- time formatting ----

const N = 1_000_000_000;

test('relTime', () => {
  const cases = [
    [N + 5 * SEC, 'now'],           // future clamps to 0
    [N, 'now'],
    [N - 59 * SEC, 'now'],
    [N - 60 * SEC, '1m ago'],
    [N - 89 * SEC, '1m ago'],
    [N - 90 * SEC, '2m ago'],
    [N - 3599 * SEC, '60m ago'],
    [N - HOUR, '1h ago'],
    [N - 86399 * SEC, '24h ago'],
    [N - DAY, '1d ago'],
    [N - 2.5 * DAY, '3d ago'],
  ];
  for (const [ts, want] of cases) assert.equal(M.relTime(ts, N), want, String(N - ts));
});

test('relUntil', () => {
  const cases = [
    [N - 5 * SEC, 'in 1m'],          // past clamps to 0, min 1m
    [N, 'in 1m'],
    [N + 30 * SEC, 'in 1m'],
    [N + 90 * SEC, 'in 2m'],
    [N + 3599 * SEC, 'in 60m'],
    [N + HOUR, 'in 1h'],
    [N + 86399 * SEC, 'in 24h'],
    [N + DAY, 'in 1d'],
    [N + 2.5 * DAY, 'in 3d'],
  ];
  for (const [ts, want] of cases) assert.equal(M.relUntil(ts, N), want, String(ts - N));
});

test('exactTime is toLocaleString', () => {
  assert.equal(M.exactTime(N), new Date(N).toLocaleString());
});

test('uptime', () => {
  const cases = [
    [-5, '0m'], [0, '0m'], [MIN - 1, '0m'], [MIN, '1m'], [59 * MIN, '59m'],
    [HOUR, '1h 0m'], [3 * HOUR + 5 * MIN, '3h 5m'],
    [DAY, '1d 0h'], [DAY + 5 * MIN, '1d 0h'], [2 * DAY + 4 * HOUR + 59 * MIN, '2d 4h'],
  ];
  for (const [ms, want] of cases) assert.equal(M.uptime(ms), want, String(ms));
});

test('plural', () => {
  assert.equal(M.plural(0, 'file'), '0 files');
  assert.equal(M.plural(1, 'file'), '1 file');
  assert.equal(M.plural(2, 'file'), '2 files');
  assert.equal(M.plural(1, 'push', 'pushes'), '1 push');
  assert.equal(M.plural(2, 'push', 'pushes'), '2 pushes');
});

test('fullDate, weekday', () => {
  const t = L(2026, 1, 7, 15);
  assert.equal(M.fullDate(t), new Date(t).toLocaleDateString(undefined, { dateStyle: 'full' }));
  assert.equal(M.weekday(t), new Date(t).toLocaleDateString(undefined, { weekday: 'short' }));
});

test('rangeLabel: t1 is exclusive', () => {
  const f = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const t0 = L(2026, 1, 4), t1 = L(2026, 1, 11);
  assert.equal(M.rangeLabel(t0, t1), `${f(t0)} – ${f(L(2026, 1, 10))}`);
});

test('binLabel', () => {
  const edges = [L(2026, 1, 7, 16), L(2026, 1, 7, 20)];
  const A = new Date(edges[0]).toLocaleString(undefined,
    { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const B = new Date(edges[1]).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  assert.equal(M.binLabel(edges, 0), `${A} – ${B}`);
});

// ---- calendar ----

test('dayStart: local midnight', () => {
  assert.equal(M.dayStart(L(2026, 1, 7, 13, 5)), L(2026, 1, 7));
  assert.equal(M.dayStart(L(2026, 1, 7)), L(2026, 1, 7));
  assert.equal(M.dayStart(L(2026, 1, 7) - 1), L(2026, 1, 6));
  assert.equal(M.dayStart(L(2026, 3, 8, 12)), L(2026, 3, 8));   // DST start day
});

test('weekStartOf: local Sunday 00:00', () => {
  // 2026-01-04 is a Sunday.
  assert.equal(M.weekStartOf(L(2026, 1, 7, 13)), L(2026, 1, 4));
  assert.equal(M.weekStartOf(L(2026, 1, 4)), L(2026, 1, 4));
  assert.equal(M.weekStartOf(L(2026, 1, 10, 23, 59)), L(2026, 1, 4));
  assert.equal(M.weekStartOf(L(2026, 1, 3, 23, 59)), L(2025, 12, 28));
  assert.equal(M.weekStartOf(L(2026, 3, 10)), L(2026, 3, 8));   // across DST start
});

test('isNight: local hour < 8', () => {
  assert.equal(M.isNight(L(2026, 1, 7, 0)), true);
  assert.equal(M.isNight(L(2026, 1, 7, 7, 59)), true);
  assert.equal(M.isNight(L(2026, 1, 7, 8)), false);
  assert.equal(M.isNight(L(2026, 1, 7, 23)), false);
});

test('isMidnight: local hour 0 and minute 0', () => {
  assert.equal(M.isMidnight(L(2026, 1, 7)), true);
  assert.equal(M.isMidnight(L(2026, 1, 7) + 30 * SEC), true);
  assert.equal(M.isMidnight(L(2026, 1, 7, 0, 1)), false);
  assert.equal(M.isMidnight(L(2026, 1, 7, 1)), false);
});

// ---- year row ----

test('yearLevel', () => {
  const cases = [
    [0, 4, 0], [-1, 4, 0], [1, 4, 1], [2, 4, 2], [3, 4, 3], [4, 4, 4], [5, 4, 4],
    [1, 0, 1], [2, 0, 4], [1, 8, 1], [2, 8, 1], [3, 8, 2],
  ];
  for (const [k, max, want] of cases) assert.equal(M.yearLevel(k, max), want, `${k}/${max}`);
});

// now = Wed 2026-01-07 15:00. today weekday 3 -> start = today - 367 days = Sun 2025-01-05.
const NOW = L(2026, 1, 7, 15);
const START = L(2025, 1, 5);

test('yearGrid: start, weeks and day layout', () => {
  const g = M.yearGrid([], NOW);
  assert.equal(g.start, START);
  assert.equal(g.days.length, 368);
  assert.equal(g.weeks, 53);
  g.days.forEach((d, i) => {
    const t = new Date(2025, 0, 5 + i).getTime();
    assert.equal(d.t, t, `day ${i}`);
    assert.equal(d.col, Math.floor(i / 7));
    assert.equal(d.row, new Date(t).getDay());
    assert.equal(d.week, M.weekStartOf(t));
  });
  assert.equal(g.days.at(-1).t, L(2026, 1, 7));
});

test('yearGrid: now on a Sunday starts 364 days back', () => {
  const g = M.yearGrid([], L(2026, 1, 4, 1));
  assert.equal(g.start, START);
  assert.equal(g.days.length, 365);
  assert.equal(g.weeks, 53);
  assert.equal(g.days.at(-1).row, 0);
});

test('yearGrid: empty activity -> zero totals, max 1', () => {
  const g = M.yearGrid([], NOW);
  assert.equal(g.max, 1);
  for (const d of g.days) {
    assert.equal(d.total, 0);
    assert.equal(d.level, 0);
    assert.deepEqual(d.chats, []);
  }
});

test('yearGrid: per-day chats summed, count descending, ties first seen; before-start and zero skipped', () => {
  const activity = [
    { id: 'a', hours: [[L(2026, 1, 6, 9), 1], [L(2026, 1, 7, 10), 2], [L(2026, 1, 7, 14), 1], [L(2025, 1, 4, 10), 9]] },
    { id: 'b', hours: [[L(2026, 1, 6, 10), 1], [L(2026, 1, 7, 1), 5], [L(2026, 1, 5, 10), 0]] },
  ];
  const g = M.yearGrid(activity, NOW);
  const day = (t) => g.days.find((d) => d.t === t);
  assert.deepEqual(day(L(2026, 1, 7)).chats, [['b', 5], ['a', 3]]);
  assert.deepEqual(day(L(2026, 1, 6)).chats, [['a', 1], ['b', 1]]);
  assert.deepEqual(day(L(2026, 1, 5)).chats, []);
  assert.equal(day(L(2026, 1, 7)).total, 8);
  assert.equal(g.max, 8);
  assert.equal(day(L(2026, 1, 7)).level, 4);
  assert.equal(day(L(2026, 1, 6)).level, M.yearLevel(2, 8));
  assert.equal(g.days.reduce((s, d) => s + d.total, 0), 10);
});

test('yearGrid: months at each 1st of month', () => {
  const g = M.yearGrid([], NOW);
  const want = g.days.filter((d) => new Date(d.t).getDate() === 1).map((d) =>
    ({ col: d.col, label: new Date(d.t).toLocaleDateString(undefined, { month: 'short' }) }));
  assert.equal(want.length, 12);
  assert.deepEqual(g.months, want);
  assert.equal(g.months[0].col, 3);   // 2025-02-01 is day index 27
});

test('yearSelectedCol', () => {
  const g = M.yearGrid([], NOW);
  assert.equal(M.yearSelectedCol(g, null), g.weeks - 1);
  assert.equal(M.yearSelectedCol(g, undefined), g.weeks - 1);
  assert.equal(M.yearSelectedCol(g, START), 0);
  assert.equal(M.yearSelectedCol(g, L(2025, 1, 12)), 1);
  assert.equal(M.yearSelectedCol(g, START + 1), null);
});

// ---- seven-day chart ----

const diffs = (edges) => edges.slice(1).map((e, i) => e - edges[i]);

test('weekEdges default: last bin holds now, floored to a 4-hour local boundary', () => {
  const e = M.weekEdges(null, L(2026, 1, 7, 15, 30) + 12345);
  assert.equal(e.length, 43);
  assert.equal(e.at(-2), L(2026, 1, 7, 12));
  assert.equal(e[0], L(2026, 1, 7, 12) - 164 * HOUR);
  assert.ok(diffs(e).every((d) => d === 4 * HOUR));
  assert.deepEqual(M.weekEdges(undefined, L(2026, 1, 7, 15)), e);
});

test('weekEdges default: boundary of the 4-hour floor', () => {
  assert.equal(M.weekEdges(null, L(2026, 1, 7, 12)).at(-2), L(2026, 1, 7, 12));
  assert.equal(M.weekEdges(null, L(2026, 1, 7, 12) - 1).at(-2), L(2026, 1, 7, 8));
});

test('weekEdges with weekStart: first edge is weekStart, 4-hour bins', () => {
  const e = M.weekEdges(L(2026, 1, 4), NOW);
  assert.equal(e.length, 43);
  assert.equal(e[0], L(2026, 1, 4));
  assert.equal(e[42], L(2026, 1, 11));
  assert.ok(diffs(e).every((d) => d === 4 * HOUR));
});

test('weekEdges across DST: one 3-hour bin in spring, one 5-hour bin in autumn', () => {
  const spring = M.weekEdges(L(2026, 3, 8), NOW);
  assert.deepEqual(diffs(spring), [3 * HOUR, ...Array(41).fill(4 * HOUR)]);
  assert.equal(spring[1], L(2026, 3, 8, 4));
  const autumn = M.weekEdges(L(2026, 11, 1), NOW);
  assert.deepEqual(diffs(autumn), [5 * HOUR, ...Array(41).fill(4 * HOUR)]);
  assert.equal(autumn[42], L(2026, 11, 8));
});

test('binIndex', () => {
  const e = [0, 10, 20];
  const cases = [[-1, -1], [0, 0], [9, 0], [10, 1], [19, 1], [20, -1], [99, -1]];
  for (const [t, want] of cases) assert.equal(M.binIndex(t, e), want, String(t));
});

test('weekBins: stack order colored first, then lastAt descending; counts per bin', () => {
  const edges = [0, 10, 20, 30];
  const colors = new Map([['a', 1], ['c', 2]]);
  const chats = [
    { id: 'a', lastAt: 5, times: [1, 2, 15] },
    { id: 'b', lastAt: 9, times: [3] },
    { id: 'c', lastAt: 7, times: [25] },
    { id: 'd', lastAt: 100 },
    { id: 'e', lastAt: 50, times: [40, -1] },
  ];
  const got = M.weekBins(chats, edges, colors);
  assert.deepEqual(got.bins, [
    [{ id: 'a', k: 2 }, { id: 'b', k: 1 }],
    [{ id: 'a', k: 1 }],
    [{ id: 'c', k: 1 }],
  ]);
  assert.deepEqual(got.chats, ['c', 'a', 'b']);
  assert.equal(got.max, 3);
});

test('weekBins: equal lastAt keeps input order', () => {
  const got = M.weekBins([{ id: 'y', lastAt: 1, times: [1] }, { id: 'x', lastAt: 1, times: [1] }],
    [0, 10], new Map());
  assert.deepEqual(got.chats, ['y', 'x']);
  assert.deepEqual(got.bins, [[{ id: 'y', k: 1 }, { id: 'x', k: 1 }]]);
});

test('weekBins: no events -> empty bins, max 1', () => {
  assert.deepEqual(M.weekBins([], [0, 10, 20], new Map()), { bins: [[], []], max: 1, chats: [] });
});

// ---- chats ----

test('chatIndex: no input -> []', () => assert.deepEqual(M.chatIndex(), []));

test('chatIndex: activity entry fields and defaults', () => {
  assert.deepEqual(M.chatIndex([{ id: 'a', title: 't', cwd: '/r', lastAt: 5 }]),
    [{ id: 'a', title: 't', cwd: '/r', lastAt: 5, agentState: null }]);
  assert.deepEqual(M.chatIndex([{ id: 'abcdefghij' }]),
    [{ id: 'abcdefghij', title: 'abcdefgh', cwd: null, lastAt: 0, agentState: null }]);
});

test('chatIndex: summary merge', () => {
  const act = [{ id: 'a', title: 't', cwd: '/r', lastAt: 5 }];
  const one = (sums) => M.chatIndex(act, new Map(sums.map((s) => [s.id, s])))[0];
  assert.deepEqual(one([{ id: 'a', title: 'u', cwd: '/x', lastAt: 3 }]),
    { id: 'a', title: 'u', cwd: '/r', lastAt: 5, agentState: null });
  assert.equal(one([{ id: 'a', title: '', lastAt: 9 }]).title, 't');
  assert.equal(one([{ id: 'a', lastAt: 9 }]).lastAt, 9);
  const noCwd = M.chatIndex([{ id: 'a' }], new Map([['a', { id: 'a', cwd: '/x' }]]))[0];
  assert.equal(noCwd.cwd, '/x');
  assert.equal(noCwd.lastAt, 0);
});

test('chatIndex: app session merge', () => {
  const act = [{ id: 'a', title: 't', cwd: '/r', lastAt: 5 }];
  const one = (s, a = act) => M.chatIndex(a, new Map(), [{ id: 'a', ...s }])[0];
  assert.equal(one({ name: 'n', title: 'v' }).title, 'n');
  assert.equal(one({ name: '', title: 'v' }).title, 't');
  assert.equal(one({ title: 'v' }, []).title, 'v');
  assert.equal(one({}, []).title, 'a');
  assert.equal(one({ cwd: '/x' }).cwd, '/r');
  assert.equal(one({ cwd: '/x' }, []).cwd, '/x');
  assert.equal(one({ ts: 9 }).lastAt, 9);
  assert.equal(one({ ts: 1 }).lastAt, 5);
  assert.equal(one({}).lastAt, 5);
  assert.equal(one({ agentState: 'x' }).agentState, 'x');
  assert.equal(one({}).agentState, null);
});

test('chatIndex: order of first appearance across sources, one entry per id', () => {
  const got = M.chatIndex(
    [{ id: 'b' }],
    new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]),
    [{ id: 'c' }, { id: 'a' }],
  );
  assert.deepEqual(got.map((c) => c.id), ['b', 'a', 'c']);
});

test('groupByCwd', () => {
  const c = (id, cwd, lastAt) => ({ id, cwd, lastAt });
  const got = M.groupByCwd([c('a', '/r', 1), c('b', '/x', 5), c('c', '/r', 3), c('d', null, 4), c('e', '/r', 3)]);
  assert.deepEqual(got.map((g) => [g.cwd, g.lastAt, g.chats.map((x) => x.id)]), [
    ['/x', 5, ['b']],
    [null, 4, ['d']],
    ['/r', 3, ['c', 'e', 'a']],
  ]);
  assert.deepEqual(M.groupByCwd([]), []);
});

test('groupByCwd: equal group lastAt keeps first-appearance order', () => {
  const got = M.groupByCwd([{ id: 'a', cwd: '/y', lastAt: 1 }, { id: 'b', cwd: '/x', lastAt: 1 }]);
  assert.deepEqual(got.map((g) => g.cwd), ['/y', '/x']);
});

// ---- summary facts ----

const F = (path, operation, o = {}) => ({ path, expression: path, operation, ...o });

test('modifiedFiles: keeps OP_MARK operations only; missing files -> []', () => {
  const files = ['create', 'read', 'update', 'delete', 'write', 'unknown'].map((op) => F('/r/f', op));
  assert.deepEqual(M.modifiedFiles({ files }).map((f) => f.operation), ['create', 'update', 'delete', 'write']);
  assert.deepEqual(M.modifiedFiles({}), []);
});

test('facts: distinct path ?? expression of modified files; succeeded pushes', () => {
  const s = {
    files: [F('/r/f', 'write'), F('/r/f', 'update'), F(null, 'write', { expression: 'f*' }), F('/r/g', 'read')],
    pushes: [{ status: 'succeeded' }, { status: 'attempted' }, { status: 'succeeded' }],
  };
  assert.deepEqual(M.facts(s), { files: 2, pushes: 2 });
  assert.deepEqual(M.facts({}), { files: 0, pushes: 0 });
});

test('factsText', () => {
  assert.equal(M.factsText({ files: [F('/r/f', 'write')] }), '1 file · 0 pushes');
  assert.equal(M.factsText({ files: [F('/r/f', 'write'), F('/r/g', 'write')], pushes: [{ status: 'succeeded' }] }),
    '2 files · 1 push');
});

test('dirGroups: keys, lastAt, count, ops, list, order', () => {
  const s = {
    files: [
      F('/a/f', 'create', { timestamp: 10 }),
      F('/a/g', 'update', { timestamp: 30 }),
      F('/a/f', 'update', { timestamp: 20 }),
      F('/b/f', 'write', { timestamp: 5 }),
      F(null, 'write', { expression: 'f*', timestamp: 40 }),
      F('f', 'delete'),
      F('/f', 'delete', { timestamp: 1 }),
      F('/d/f', 'write'),
      F('/c/f', 'read', { timestamp: 99 }),
    ],
    dirs: [{ dir: '/b', lastAt: 100 }],
  };
  assert.deepEqual(M.dirGroups(s), [
    { dir: '/b', lastAt: 100, count: 1, ops: 'W', list: 'W /b/f' },
    { dir: '/a', lastAt: 30, count: 2, ops: 'AM', list: 'A /a/f\nM /a/g\nM /a/f' },
    { dir: '/', lastAt: 1, count: 2, ops: 'D', list: 'D f\nD /f' },
    { dir: '/d', lastAt: null, count: 1, ops: 'W', list: 'W /d/f' },
    { dir: null, lastAt: 40, count: 1, ops: 'W', list: 'W f*' },
  ]);
});

test('dirGroups: missing files -> []', () => assert.deepEqual(M.dirGroups({}), []));

test('pushTarget', () => {
  assert.equal(M.pushTarget({ remote: 'o', branch: 'b' }), 'o → b');
  assert.equal(M.pushTarget({}), '? → ?');
  assert.equal(M.pushTarget({ remote: null, branch: 'b' }), '? → b');
  assert.equal(M.pushTarget({ remote: 'o', branch: null, tag: 't' }), 'o → tag t');
  assert.equal(M.pushTarget({ remote: 'o', branch: 'b', tag: 't' }), 'o → b');
});

test('pushStatus replaces every _ with a space', () => {
  assert.equal(M.pushStatus({ status: 'up_to_date' }), 'up to date');
  assert.equal(M.pushStatus({ status: 'dry_run' }), 'dry run');
  assert.equal(M.pushStatus({ status: 'succeeded' }), 'succeeded');
});

// ---- running tasks ----

test('runningTasks: all running tasks with chatId, startedAt descending, missing as 0, stable', () => {
  const sums = new Map([
    ['s1', { id: 's1', running: [{ taskId: 'a', startedAt: 1 }, { taskId: 'b', startedAt: 3 }] }],
    ['s2', { id: 's2', running: [{ taskId: 'c' }, { taskId: 'd', startedAt: 1 }] }],
    ['s3', { id: 's3', running: [] }],
  ]);
  const got = M.runningTasks(sums.values());
  assert.deepEqual(got.map((t) => [t.taskId, t.chatId]), [['b', 's1'], ['a', 's1'], ['d', 's2'], ['c', 's2']]);
  assert.equal(got[0].startedAt, 3);
  assert.deepEqual(M.runningTasks([]), []);
});

// ---- harness status ----

test('mcpCounts: every MCP_STATES key, plus other states seen', () => {
  assert.deepEqual(M.mcpCounts([]),
    { failed: 0, 'needs auth': 0, pending: 0, connected: 0, disabled: 0 });
  assert.deepEqual(M.mcpCounts([{ state: 'failed' }, { state: 'failed' }, { state: 'x' }]),
    { failed: 2, 'needs auth': 0, pending: 0, connected: 0, disabled: 0, x: 1 });
});

const mcps = [
  { name: 'b', state: 'connected' },
  { name: 'A', state: 'failed' },
  { name: 'a', state: 'connected' },
  { name: 'c', state: 'zz' },
  { name: 'd', state: 'disabled' },
  { name: 'e', state: 'needs auth' },
];
const names = (xs) => xs.map((m) => m.name);

test('mcpVisible: all, sorted by state order then name, unknown states last', () => {
  assert.deepEqual(names(M.mcpVisible(mcps, 'all', '')), ['A', 'e', 'a', 'b', 'd', 'c']);
});

test('mcpVisible: one state', () => {
  assert.deepEqual(names(M.mcpVisible(mcps, 'connected', '')), ['a', 'b']);
  assert.deepEqual(names(M.mcpVisible(mcps, 'zz', '')), ['c']);
  assert.deepEqual(names(M.mcpVisible(mcps, 'pending', '')), []);
});

test('mcpVisible: name filter is case-insensitive substring', () => {
  assert.deepEqual(names(M.mcpVisible(mcps, 'all', 'a')), ['A', 'a']);
  assert.deepEqual(names(M.mcpVisible(mcps, 'connected', 'A')), ['a']);
  assert.deepEqual(names(M.mcpVisible(mcps, 'all', 'q')), []);
});

test('mcpStateLabel', () => {
  assert.equal(M.mcpStateLabel('needs auth'), 'need auth');
  for (const s of ['failed', 'pending', 'connected', 'disabled', 'x']) assert.equal(M.mcpStateLabel(s), s);
});
