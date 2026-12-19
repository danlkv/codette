// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Summary invariants (doc/dashboard.contract.md "Invariants"): M3, and the summary side of M1.
// The index side of M1 and M2 are in index.invariants.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './summary.js';
import claude from './readers/claude.js';
import { forAll } from './prop.test.js';
import {
  items, prompt, reply, bg, task, stop, result, notification, other,
  jsonl, user, aiTitle, customTitle,
} from './helpers.test.js';

const HOUR = 3_600_000;
const opts = () => ({ id: 's', harness: 'claude', home: '/h' });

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

test('M1: prompts are the eligible prompt timestamps, ascending, no nulls; summarize sets no running', async () => {
  await forAll(transcript, (xs) => {
    const s = summarize(xs, opts());
    const eligible = xs.filter((x) => x.kind === 'message' && x.role === 'user' && !x.meta && !x.sidechain && x.timestamp !== null);
    assert.deepEqual(s.prompts, eligible.map((x) => x.timestamp).sort((x, y) => x - y));
    assert.ok(!s.running?.length, 'running set by summarize');
  }, { runs: 400 });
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
