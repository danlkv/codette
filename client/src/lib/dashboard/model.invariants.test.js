// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Client model invariants C1-C3 (doc/dashboard.contract.md "Invariants"), on generated
// chat sets and prompt times. Fixed time zone with daylight saving time.

process.env.TZ = 'America/New_York';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as M from './model.js';
import { forAll } from '../../../../host/dashboard/prop.test.js';

const HOUR = 3600000;
const DAY = 86400000;

/** Chats with start <= end, on hour granularity over ~60 days. */
function chats(R, n = R.range(1, 30)) {
  return Array.from({ length: n }, (_, i) => {
    const start = R.int(60) * DAY + R.int(24) * HOUR;
    return { id: `c${i}`, start, end: start + R.pick([0, R.int(10) * DAY, R.int(48) * HOUR]) };
  });
}

test('C1: adding a chat that starts after all others changes no existing color', async () => {
  await forAll(
    (R) => {
      const cs = chats(R);
      const last = Math.max(...cs.map((c) => c.start));
      const start = last + 1 + R.int(10) * DAY;
      return { cs, extra: { id: 'n', start, end: start + R.int(5) * DAY } };
    },
    ({ cs, extra }) => {
      const before = M.assignColors(cs);
      const after = M.assignColors([...cs, extra]);
      for (const c of cs) assert.equal(after.get(c.id), before.get(c.id), c.id);
    },
    { runs: 400 },
  );
});

test('C2: two chats with the same non-grey color are at least 7 days apart', async () => {
  await forAll(chats, (cs) => {
    const colors = M.assignColors(cs);
    const held = cs.filter((c) => colors.has(c.id));
    for (const c of held) assert.ok(colors.get(c.id) >= 1 && colors.get(c.id) <= M.SLOTS);
    for (const a of held) {
      for (const b of held) {
        if (a === b || colors.get(a.id) !== colors.get(b.id)) continue;
        const [x, y] = a.start <= b.start ? [a, b] : [b, a];
        assert.ok(x.end <= y.start - 7 * DAY, `${x.id} and ${y.id} share slot ${colors.get(a.id)}`);
      }
    }
  }, { runs: 400 });
});

// Weeks around both 2026 DST changes and ordinary weeks.
const SUNDAYS = [[2026, 1, 4], [2026, 3, 1], [2026, 3, 8], [2026, 10, 25], [2026, 11, 1], [2026, 6, 14]]
  .map(([y, m, d]) => new Date(y, m - 1, d).getTime());

test('C3: each prompt inside the shown week is counted in exactly one bin', async () => {
  await forAll(
    (R) => {
      const weekStart = R.bool(0.3) ? null : R.pick(SUNDAYS);
      const now = R.pick(SUNDAYS) + R.int(7 * DAY);
      const lo = (weekStart ?? now - 7 * DAY) - DAY;
      const cs = Array.from({ length: R.range(0, 5) }, (_, i) => ({
        id: `c${i}`,
        lastAt: R.int(1e6),
        times: R.bool(0.1) ? undefined : R.list((r) => lo + r.int(9 * DAY), 0, 12),
      }));
      const colors = new Map(cs.filter(() => R.bool()).map((c, i) => [c.id, (i % 8) + 1]));
      return { weekStart, now, cs, colors };
    },
    ({ weekStart, now, cs, colors }) => {
      const edges = M.weekEdges(weekStart, now);
      for (let i = 1; i < edges.length; i++) assert.ok(edges[i] > edges[i - 1], 'edges ascending');
      const { bins } = M.weekBins(cs, edges, colors);
      assert.equal(bins.length, edges.length - 1);
      for (const c of cs) {
        const inWeek = (c.times ?? []).filter((t) => t >= edges[0] && t < edges.at(-1));
        bins.forEach((bin, i) => {
          const want = inWeek.filter((t) => t >= edges[i] && t < edges[i + 1]).length;
          const got = bin.find((x) => x.id === c.id)?.k ?? 0;
          assert.equal(got, want, `${c.id} bin ${i}`);
        });
        const total = bins.reduce((n, bin) => n + (bin.find((x) => x.id === c.id)?.k ?? 0), 0);
        assert.equal(total, inWeek.length, c.id);
      }
    },
    { runs: 400 },
  );
});

// ---- client model rules without a table, as properties (contract "Client model") ----

const L = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
/** Random time in 2026 (covers both DST changes). */
const anyTime = (R) => L(2026, 1, 1) + R.int(365 * 24) * HOUR + R.int(HOUR);
const sameOrder = (xs, key) => xs.every((x, i) => i === 0 || key(xs[i - 1], x) <= 0);

test('assignColors: each chat, oldest first, takes the free slot whose holder ended earliest (lowest on ties)', async () => {
  await forAll((R) => ({ cs: chats(R), slots: R.range(1, 4), gap: R.pick([0, DAY, 7 * DAY]) }), ({ cs, slots, gap }) => {
    const got = M.assignColors(cs, { slots, gap });
    const sorted = [...cs].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const end = Array(slots + 1).fill(-Infinity);
    for (const c of sorted) {
      const free = [];
      for (let s = 1; s <= slots; s++) if (end[s] <= c.start - gap) free.push(s);
      if (!free.length) { assert.ok(!got.has(c.id), `${c.id} has a slot but none is free`); continue; }
      const want = free.reduce((b, s) => (end[s] < end[b] ? s : b));
      assert.equal(got.get(c.id), want, c.id);
      end[want] = c.end;
    }
  }, { runs: 400 });
});

test('activitySpans: one span per entry, end = lastAt, start = startedAt ?? lastAt', async () => {
  await forAll(
    (R) => R.list((r) => ({ id: `c${r.int(9)}`, lastAt: r.int(100), startedAt: r.pick([null, undefined, r.int(100)]) }), 0, 5),
    (activity) => {
      const spans = M.activitySpans(activity);
      assert.equal(spans.length, activity.length);
      activity.forEach((a, i) => {
        assert.deepEqual(spans[i], { id: a.id, start: a.startedAt ?? a.lastAt, end: a.lastAt });
      });
    },
  );
});

test('calendar: dayStart, weekStartOf, isNight, isMidnight follow local time', async () => {
  await forAll(anyTime, (t) => {
    const d = new Date(t);
    const ds = M.dayStart(t);
    assert.equal(ds, new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime());
    const ws = M.weekStartOf(t);
    assert.equal(ws, new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay()).getTime());
    assert.equal(M.isNight(t), d.getHours() < 8);
    assert.equal(M.isMidnight(t), d.getHours() === 0 && d.getMinutes() === 0);
    assert.equal(M.isMidnight(ds + 30 * 1000), true);
  }, { runs: 500 });
});

test('yearLevel: 0 for k <= 0, else min(4, 1 + floor((k - 1) / max(1, max) * 4))', async () => {
  await forAll((R) => ({ k: R.range(-2, 40), max: R.range(0, 40) }), ({ k, max }) => {
    assert.equal(M.yearLevel(k, max), k <= 0 ? 0 : Math.min(4, 1 + Math.floor((k - 1) / Math.max(1, max) * 4)));
  }, { runs: 500 });
});

test('yearGrid: consecutive days from the Sunday 52+ weeks back to today, prompts counted per local day', async () => {
  await forAll(
    (R) => {
      const now = anyTime(R);
      const activity = R.list((r) => ({ id: `c${r.int(4)}`, prompts: r.list((q) => now - q.int(q.bool() ? 3 : 400) * DAY - q.int(DAY), 0, 8).sort((x, y) => x - y) }), 0, 4);
      return { now, activity };
    },
    ({ now, activity }) => {
      const g = M.yearGrid(activity, now);
      const today = M.dayStart(now), wd = new Date(today).getDay();
      const td = new Date(today);
      assert.equal(g.start, new Date(td.getFullYear(), td.getMonth(), td.getDate() - 364 - wd).getTime());
      assert.equal(g.days.at(-1).t, today);
      const totals = new Map();
      g.days.forEach((d, i) => {
        const s = new Date(g.start);
        assert.equal(d.t, new Date(s.getFullYear(), s.getMonth(), s.getDate() + i).getTime());
        assert.equal(d.col, Math.floor(i / 7));
        assert.equal(d.row, new Date(d.t).getDay());
        assert.equal(d.week, M.weekStartOf(d.t));
        assert.equal(d.total, d.chats.reduce((n, [, c]) => n + c, 0));
        assert.ok(sameOrder(d.chats, (a, b) => b[1] - a[1]), 'chats count descending');
      });
      for (const a of activity) for (const h of a.prompts) {
        if (h < g.start) continue;
        totals.set(M.dayStart(h), (totals.get(M.dayStart(h)) ?? 0) + 1);
      }
      for (const d of g.days) for (const [id, c] of d.chats) {
        assert.ok(c > 0, `${id} listed with no prompt`);
        assert.equal(c, activity.filter((a) => a.id === id).flatMap((a) => a.prompts).filter((h) => h >= g.start && M.dayStart(h) === d.t).length, id);
      }
      for (const d of g.days) assert.equal(d.total, totals.get(d.t) ?? 0, new Date(d.t).toString());
      assert.equal(g.max, Math.max(1, ...g.days.map((d) => d.total)));
      for (const d of g.days) assert.equal(d.level, M.yearLevel(d.total, g.max));
      assert.equal(g.weeks, g.days.at(-1).col + 1);
      assert.deepEqual(g.months, g.days.filter((d) => new Date(d.t).getDate() === 1)
        .map((d) => ({ col: d.col, label: new Date(d.t).toLocaleDateString(undefined, { month: 'short' }) })));
      assert.equal(M.yearSelectedCol(g, null), g.weeks - 1);
      const pick = g.days[Math.floor(g.days.length / 3)];
      assert.equal(M.yearSelectedCol(g, pick.week), g.days.find((d) => d.week === pick.week).col);
      assert.equal(M.yearSelectedCol(g, pick.week + 1), null);
    },
    { runs: 60 },
  );
});

test('weekEdges and binIndex: 43 ascending 4-hour wall-clock edges; default last bin holds now', async () => {
  await forAll((R) => ({ now: anyTime(R), weekStart: R.bool(0.4) ? M.weekStartOf(anyTime(R)) : null }), ({ now, weekStart }) => {
    const e = M.weekEdges(weekStart, now);
    assert.equal(e.length, M.NBINS + 1);
    for (let i = 1; i < e.length; i++) {
      const a = new Date(e[i - 1]), b = new Date(e[i]);
      assert.ok(e[i] > e[i - 1]);
      assert.equal((b.getHours() - a.getHours() + 24) % 24, 4, `edge ${i}`);
    }
    if (weekStart == null) {
      assert.ok(e[41] <= now && now < e[42]);
      const c = new Date(e[41]);
      assert.deepEqual([c.getHours() % 4, c.getMinutes(), c.getSeconds(), c.getMilliseconds()], [0, 0, 0, 0]);
    } else {
      assert.equal(e[0], weekStart);
    }
    for (const t of [e[0] - 1, e[0], now, e[42] - 1, e[42], e[20]]) {
      const i = M.binIndex(t, e);
      if (t < e[0] || t >= e[42]) assert.equal(i, -1);
      else assert.ok(e[i] <= t && t < e[i + 1], `t in bin ${i}`);
    }
  }, { runs: 300 });
});

test('weekBins: colored chats first, then lastAt descending (stable); max = max(1, largest bin)', async () => {
  await forAll(
    (R) => {
      const cs = Array.from({ length: R.range(0, 6) }, (_, i) => ({ id: `c${i}`, lastAt: R.int(4), times: R.list((r) => r.int(40), 0, 6) }));
      return { cs, colored: cs.filter(() => R.bool()).map((c) => c.id) };
    },
    ({ cs, colored }) => {
      const colors = new Map(colored.map((id, i) => [id, i + 1]));
      const { bins, max, chats: order } = M.weekBins(cs, [0, 10, 20, 30], colors);
      const want = [...cs].sort((a, b) => (colors.has(a.id) ? 0 : 1) - (colors.has(b.id) ? 0 : 1) || b.lastAt - a.lastAt)
        .filter((c) => c.times.some((t) => t < 30)).map((c) => c.id);
      assert.deepEqual(order, want);
      for (const bin of bins) assert.deepEqual(bin.map((x) => x.id), want.filter((id) => bin.some((x) => x.id === id)));
      assert.equal(max, Math.max(1, ...bins.map((b) => b.reduce((n, x) => n + x.k, 0))));
    },
    { runs: 300 },
  );
});

test('chatIndex: one entry per id in first-appearance order, merged by source precedence', async () => {
  await forAll(
    (R) => {
      const ids = ['abcdefghij', 'b', 'c'];
      const t = (r) => r.pick(['', 't', 'u']);
      const activity = R.shuffle(ids).filter(() => R.bool()).map((id) => ({ id, title: t(R), cwd: R.pick([undefined, '/a']), lastAt: R.pick([undefined, R.int(9)]) }));
      const sums = R.shuffle(ids).filter(() => R.bool()).map((id) => ({ id, title: t(R), cwd: R.pick([undefined, '/s']), lastAt: R.pick([undefined, R.int(9)]) }));
      const app = R.shuffle(ids).filter(() => R.bool()).map((id) => ({ id, name: t(R), title: t(R), cwd: R.pick([undefined, '/p']), ts: R.pick([undefined, R.int(9)]), agentState: R.pick([undefined, 'x']) }));
      return { activity, sums, app };
    },
    ({ activity, sums, app }) => {
      const got = M.chatIndex(activity, new Map(sums.map((s) => [s.id, s])), app);
      const order = [...new Set([...activity, ...sums, ...app].map((x) => x.id))];
      assert.deepEqual(got.map((c) => c.id), order);
      for (const c of got) {
        const a = activity.find((x) => x.id === c.id), s = sums.find((x) => x.id === c.id), p = app.find((x) => x.id === c.id);
        assert.equal(c.title, p?.name || s?.title || a?.title || p?.title || c.id.slice(0, 8));
        assert.equal(c.cwd, a?.cwd ?? s?.cwd ?? p?.cwd ?? null);
        assert.equal(c.lastAt, Math.max(a?.lastAt ?? 0, s?.lastAt ?? 0, p?.ts ?? 0));
        assert.equal(c.agentState, p?.agentState ?? null);
      }
    },
    { runs: 300 },
  );
});

test('groupByCwd: one group per cwd, chats and groups by lastAt descending (stable)', async () => {
  await forAll(
    (R) => R.list((r) => ({ id: `c${r.int(99)}`, cwd: r.pick(['/a', '/b', null]), lastAt: r.int(5) }), 0, 8),
    (cs) => {
      const groups = M.groupByCwd(cs);
      assert.deepEqual(groups.map((g) => g.cwd).sort(), [...new Set(cs.map((c) => c.cwd))].sort());
      for (const g of groups) {
        assert.deepEqual(g.chats, cs.filter((c) => c.cwd === g.cwd).sort((a, b) => b.lastAt - a.lastAt));
        assert.equal(g.lastAt, g.chats[0].lastAt);
      }
      assert.ok(sameOrder(groups, (a, b) => b.lastAt - a.lastAt));
    },
    { runs: 300 },
  );
});

const OPS = ['create', 'update', 'write', 'delete', 'read', 'unknown'];
const fileF = (R) => {
  const path = R.pick([null, '/a/f', '/a/g', '/b/f', '/f', 'f']);
  return { path, expression: path ?? R.pick(['f*', '$F']), operation: R.pick(OPS), ...(R.bool(0.8) ? { timestamp: R.int(50) } : {}) };
};
const dirKey = (p) => (p === null ? null : p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : '/');

test('summary facts: modified files, facts, dirGroups follow the rules for any findings', async () => {
  await forAll(
    (R) => ({
      files: R.bool(0.9) ? R.list(fileF, 0, 8) : undefined,
      pushes: R.bool(0.9) ? R.list((r) => ({ status: r.pick(['succeeded', 'attempted', 'rejected']) }), 0, 3) : undefined,
    }),
    (s) => {
      const mod = (s.files ?? []).filter((f) => f.operation in M.OP_MARK);
      assert.deepEqual(M.modifiedFiles(s), mod);
      const target = (f) => f.path ?? f.expression;
      assert.deepEqual(M.facts(s), { files: new Set(mod.map(target)).size, pushes: (s.pushes ?? []).filter((p) => p.status === 'succeeded').length });
      const groups = M.dirGroups(s);
      assert.deepEqual(groups.map((g) => g.dir).sort(), [...new Set(mod.map((f) => dirKey(f.path)))].sort());
      for (const g of groups) {
        const fs = mod.filter((f) => dirKey(f.path) === g.dir);
        const ts = fs.map((f) => f.timestamp).filter((t) => t != null);
        assert.equal(g.lastAt, ts.length ? Math.max(...ts) : null, `lastAt of ${g.dir}`);
        assert.equal(g.count, new Set(fs.map(target)).size);
        assert.equal(g.ops, [...new Set(fs.map((f) => M.OP_MARK[f.operation]))].join(''));
        assert.equal(g.list, fs.map((f) => `${M.OP_MARK[f.operation]} ${target(f)}`).join('\n'));
      }
      const nonNull = groups.filter((g) => g.dir !== null);
      assert.ok(groups.slice(nonNull.length).every((g) => g.dir === null), 'null dir last');
      assert.ok(sameOrder(nonNull, (a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)));
    },
    { runs: 400 },
  );
});

test('runningTasks: every running task with its chatId, startedAt descending (missing as 0), stable', async () => {
  await forAll(
    (R) => R.list((r) => ({ id: `s${r.int(9)}`, running: r.list((q) => ({ taskId: `t${q.int(99)}`, ...(q.bool(0.8) ? { startedAt: q.int(4) } : {}) }), 0, 3) }), 0, 4),
    (sums) => {
      const got = M.runningTasks(new Set(sums).values());
      const want = sums.flatMap((s) => s.running.map((t) => ({ ...t, chatId: s.id })))
        .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
      assert.deepEqual(got, want);
    },
  );
});

const STATES = ['failed', 'needs-auth', 'pending', 'connected', 'disabled'];

test('mcpCounts, mcpVisible, mcpLook: counts per state; filtered, ordered by rank then name; unknown state looks off', async () => {
  await forAll(
    (R) => ({
      mcps: R.list((r) => ({ name: r.pick(['a', 'B', 'ab', 'Ca', 'b']), state: r.pick([...STATES, 'zz']) }), 0, 8),
      state: R.pick(['all', ...STATES, 'zz']),
      filter: R.pick(['', 'a', 'A', 'b', 'q']),
    }),
    ({ mcps, state, filter }) => {
      const counts = M.mcpCounts(mcps);
      for (const s of [...STATES, ...mcps.map((m) => m.state)]) assert.ok(s in counts, s);
      for (const [s, n] of Object.entries(counts)) assert.equal(n, mcps.filter((m) => m.state === s).length, s);
      const rank = (s) => M.MCP_STATE[s]?.rank ?? Infinity;
      const want = mcps.filter((m) => (state === 'all' || m.state === state) && m.name.toLowerCase().includes(filter.toLowerCase()))
        .sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name));
      assert.deepEqual(M.mcpVisible(mcps, state, filter), want);
      for (const m of mcps) assert.deepEqual(M.mcpLook(m.state), M.MCP_STATE[m.state] ?? { label: m.state, dot: 'off', rank: Infinity });
    },
    { runs: 300 },
  );
});

test('windowIds: entries overlapping [t0, t1) in activity order, plus focusId when set and absent', async () => {
  await forAll(
    (R) => ({
      activity: Array.from({ length: R.int(6) }, (_, i) => {
        const lastAt = R.int(20);
        return { id: `c${i}`, lastAt, startedAt: R.pick([null, undefined, Math.max(0, lastAt - R.int(10))]) };
      }),
      t0: R.int(20), len: R.int(10), focusId: R.pick([null, undefined, 'c0', 'c3', 'zz']),
    }),
    ({ activity, t0, len, focusId }) => {
      const t1 = t0 + len;
      const want = activity.filter((a) => (a.startedAt ?? a.lastAt) < t1 && a.lastAt >= t0).map((a) => a.id);
      if (focusId && !want.includes(focusId)) want.push(focusId);
      assert.deepEqual(M.windowIds(activity, [t0, t1], focusId), want);
    },
    { runs: 400 },
  );
});
