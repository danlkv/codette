// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Seeded property-test harness (no tests here). Every run is reproducible:
// run i uses seed PROP_BASE + i. A failure prints the seed and the generated input.
//   PROP_SEED=<n>   run only seed n
//   PROP_RUNS=<n>   override the run count
//   PROP_BASE=<n>   shift the seed range (default 1)

/** mulberry32-based generator with small helpers. */
export function rng(seed) {
  let s = seed | 0;
  const next = () => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const R = {
    next,
    int: (n) => Math.floor(next() * n),
    range: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    bool: (p = 0.5) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    list: (gen, min = 0, max = 5) => Array.from({ length: R.range(min, max) }, () => gen(R)),
    str: (alphabet, max = 8, min = 0) =>
      Array.from({ length: R.range(min, max) }, () => R.pick(alphabet)).join(''),
    shuffle: (arr) => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) { const j = R.int(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
      return a;
    },
  };
  return R;
}

const show = (x) => {
  try { return JSON.stringify(x, (_k, v) => (v === undefined ? '<undefined>' : v), 1); } catch { return String(x); }
};

/**
 * Checks `check(input)` for inputs from `gen(R)`. Throws with seed and input on the
 * first failure. `check` may be async.
 */
export async function forAll(gen, check, { runs = 100 } = {}) {
  const only = process.env.PROP_SEED;
  const base = Number(process.env.PROP_BASE ?? 1);
  const n = Number(process.env.PROP_RUNS ?? runs);
  const seeds = only !== undefined ? [Number(only)] : Array.from({ length: n }, (_, i) => base + i);
  for (const seed of seeds) {
    const input = gen(rng(seed));
    try {
      await check(input);
    } catch (e) {
      const err = new Error(
        `property failed at seed ${seed} (rerun with PROP_SEED=${seed})\ninput: ${show(input)}\n${e.message}`,
        { cause: e });
      throw err;
    }
  }
}
