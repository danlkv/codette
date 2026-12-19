// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Summary invariants M1-M3 (doc/dashboard.contract.md "Invariants").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, activity } from './summary.js';
import claude from './readers/claude.js';
import { forAll } from './prop.test.js';
import {
  items, prompt, reply, bg, task, stop, result, notification, other,
  jsonl, user, aiTitle, customTitle,
} from './helpers.test.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const opts = (now = 0) => ({ id: 's', harness: 'claude', home: '/h', now });

/** Items with generated timestamps (non-null, not ordered). */
function transcript(R) {
  return items(...Array.from({ length: R.int(12) }, (_, i) => {
    const timestamp = R.bool(0.1) ? null : R.int(72) * HOUR + R.int(HOUR);
    const id = `c${i}`;
    return R.pick([
      () => prompt('p', { timestamp, sidechain: R.bool(0.2), meta: R.bool(0.2) }),
      () => reply('r', { timestamp }),
      () => other(R.pick(['ai-title', 'custom-title', 'zz']), { text: R.pick(['a', 'b', '']), timestamp }),
      () => task(id, 'subagent', 'd', { timestamp }),
      () => result(R.pick(['c0', 'c1', 'c2']), '', { taskId: R.pick(['a', 'b']), timestamp }),
      () => bg(id, 'x', { timestamp }),
      () => stop(id, R.pick(['a', 'b']), { timestamp }),
      () => notification(R.pick(['a', 'b']), 'completed', { timestamp }),
    ])();
  }));
}

test('M1: activity counts sum to prompts.length; each prompt is in exactly one hour', async () => {
  await forAll(transcript, (xs) => {
    const s = summarize(xs, opts());
    const hours = activity(xs);
    assert.ok(!s.prompts.includes(null), 'null timestamp in prompts');
    const eligible = xs.filter((x) => x.kind === 'message' && x.role === 'user' && !x.meta && !x.sidechain && x.timestamp !== null);
    assert.equal(s.prompts.length, eligible.length);
    assert.equal(hours.reduce((n, [, k]) => n + k, 0), s.prompts.length);
    const want = new Map();
    for (const t of s.prompts) {
      const h = Math.floor(t / HOUR) * HOUR;
      want.set(h, (want.get(h) ?? 0) + 1);
    }
    assert.deepEqual(new Map(hours), want);
  }, { runs: 400 });
});

test('M2: running is a subset of open tasks, and empty when now - lastAt > 30 min', async () => {
  await forAll(
    (R) => ({ xs: transcript(R), dt: R.pick([-MIN, 0, 29 * MIN, 30 * MIN, 30 * MIN + 1, 31 * MIN, 5 * HOUR]) }),
    ({ xs, dt }) => {
      const lastAt = summarize(xs, opts()).lastAt;
      if (lastAt === null) return;
      const s = summarize(xs, opts(lastAt + dt));
      const open = s.tasks.filter((t) => t.endedAt === null).map((t) => JSON.stringify(t));
      for (const t of s.running) assert.ok(open.includes(JSON.stringify(t)), JSON.stringify(t));
      if (dt > 30 * MIN) assert.deepEqual(s.running, []);
    },
    { runs: 400 },
  );
});

test('M3: appending a custom-title item makes title equal its text', async () => {
  await forAll(
    (R) => ({ xs: transcript(R), t: R.str(['a', 'b', ' ', 'é'], 6, 1) }),
    ({ xs, t }) => {
      const more = items(...xs.map(({ source: _s, ...rest }) => rest), other('custom-title', { text: t }));
      assert.equal(summarize(more, opts()).title, t);
    },
    { runs: 300 },
  );
});

test('M3: appending a custom-title event to a JSONL transcript makes title equal its text', async () => {
  await forAll(
    (R) => ({
      lines: R.list((r) => r.pick([() => user(r.pick(['a', 'b'])), () => aiTitle(r.pick(['x', 'y'])), () => customTitle(r.pick(['u', 'v']))])(), 0, 5),
      t: R.str(['a', 'b', ' '], 6, 1),
    }),
    ({ lines, t }) => {
      const xs = claude.read(jsonl(...lines, customTitle(t)));
      assert.equal(summarize(xs, opts()).title, t);
    },
    { runs: 200 },
  );
});
