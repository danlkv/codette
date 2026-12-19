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
