// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Shell parser invariants S1-S5 (doc/dashboard.contract.md "Invariants"), on command
// lines from a small grammar: simple commands with and without cd, ; && || | &,
// subshells, heredocs and quotes. `B` is the probe command; generated commands never
// use the name B.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseShell } from './shell.js';
import { forAll } from './prop.test.js';

// ---- grammar ----

const NAMES = ['A', 'X', 'Y', 'echo', 'cat'];
const ARGS = ['a', 'f', "'x y'", '"z"', '-n', '2'];
const CD_TARGETS = ['a', '..', '/x', '~/x', '-', ''];

const neutral = (R) => [R.pick(NAMES), ...R.list((r) => r.pick(ARGS), 0, 2), ...(R.bool(0.2) ? ['> f'] : [])].join(' ');
const cd = (R, targets = CD_TARGETS) => `cd ${R.pick(targets)}`.trimEnd();
const simple = (R, withCd = true) => (withCd && R.bool(0.4) ? cd(R) : neutral(R));
const list = (R, withCd = true, max = 3) =>
  R.list((r) => simple(r, withCd), 1, max).join(R.pick(['; ', ' && ', ' || ']));
const heredoc = (R) => `H <<${R.pick(['E', "'E'"])}\n${R.list((r) => r.pick(['x', 'cd /y', 'B', 'a; b']), 0, 2).join('\n')}\nE`;

/** One segment of a command line; may contain cd. */
function segment(R) {
  switch (R.int(6)) {
    case 0: return `(${list(R)})`;
    case 1: return `${simple(R)} | ${simple(R)}`;
    case 2: return `${simple(R)} &`;
    case 3: return heredoc(R);
    default: return list(R);
  }
}
/** A command line that ends with the probe B. */
function lineWithB(R) {
  let out = '';
  for (const seg of R.list(segment, 0, 4)) {
    out += seg + (seg.endsWith('&') ? ' ' : seg.includes('<<') ? '\n' : R.pick(['; ', ' && ', '\n']));
  }
  return out + 'B';
}

/** dir of the last command named B. */
function dir(c, start = '/r') {
  const bs = parseShell(c, start).commands.filter((x) => x.argv[0] === 'B');
  assert.ok(bs.length > 0, `no B in ${JSON.stringify(c)}`);
  return bs.at(-1).dir;
}

// ---- S1 ----

test('S1: parseShell never throws, for any string', async () => {
  const CH = ['a', ' ', ';', '&', '|', '(', ')', '{', '}', "'", '"', '\\', '$', '`', '<', '>', '\n', '#', '=', '*', 'cd', 'E', '<<E', '<<-', 'if', 'then', 'fi', 'for', 'do', 'done'];
  await forAll(
    (R) => ({ s: R.bool() ? R.str(CH, 30) : lineWithB(R), d: R.pick(['/r', null, '~', '']) }),
    ({ s, d }) => {
      const out = parseShell(s, d);
      assert.ok(Array.isArray(out.commands));
      assert.ok(Number.isInteger(out.skipped) && out.skipped >= 0, `skipped ${out.skipped}`);
    },
    { runs: 1000 },
  );
});

// ---- S2 ----

test('S2: cd in a subshell, pipeline stage or background command does not leak', async () => {
  await forAll(
    (R) => ({ P: list(R), X: list(R), x: simple(R), y: simple(R), b: simple(R) }),
    ({ P, X, x, y, b }) => {
      const base = dir(`${P}; B`);
      assert.equal(dir(`${P}; (${X}); B`), base, 'subshell');
      assert.equal(dir(`${P}; ${x} | ${y}; B`), base, 'pipeline');
      assert.equal(dir(`${P}; ${b} & B`), base, 'background');
    },
    { runs: 500 },
  );
});

// ---- S3 ----

test('S3: a neutral prefix does not change dir(B, c)', async () => {
  await forAll(
    (R) => ({ N: R.bool() ? neutral(R) : `${neutral(R)} | ${neutral(R)}`, c: lineWithB(R) }),
    ({ N, c }) => assert.equal(dir(`${N}; ${c}`), dir(c)),
    { runs: 500 },
  );
});

// ---- S4 ----

test('S4: once dir is null, later commands stay null until a cd that does not depend on the current dir', async () => {
  const UNKNOWN = ['source x', 'eval x', '. x'];
  const step = (R) => R.pick([neutral, neutral, (r) => cd(r, ['a', '..', '-']), (r) => cd(r, ['/x', '~', '~/x', '']), (r) => r.pick(UNKNOWN)])(R);
  await forAll(
    (R) => ({ c: R.list(step, 1, 8).join(R.pick(['; ', ' && ', '\n'])), start: R.pick(['/r', null]) }),
    ({ c, start }) => {
      let unknown = false, reset;
      for (const cmd of parseShell(c, start).commands) {
        if (reset !== undefined) assert.equal(cmd.dir, reset, `${cmd.argv.join(' ')} after cd`);
        else if (unknown) assert.equal(cmd.dir, null, `${cmd.argv.join(' ')} after unknown`);
        reset = undefined;
        if (cmd.dir === null) unknown = true;
        const t = cmd.argv[1];
        if (cmd.argv[0] === 'cd' && (t === undefined || t === '~' || t.startsWith('~/') || t.startsWith('/'))) {
          unknown = false;
          reset = t ?? '~';
        }
      }
    },
    { runs: 500 },
  );
});

// ---- S5 ----

const DATA = ['a', ' ', ';', '|', '&&', '&', '$(B)', '`B`', 'cd /x', 'git push o b', '"', '\\', '>', '<<E', '(', ')', '#', '\n', '$F', '*'];
const quoted = (R) => R.str(DATA, 8);
const body = (R) => R.list((r) => {
  const l = r.str(DATA.filter((d) => d !== '\n'), 5);
  return l === 'E' ? 'E2' : l;
}, 0, 3).join('\n');

function s5line({ pre, q, h, delim, post }) {
  return `${pre}; Q '${q}' a; Z <<${delim}\n${h}\nE\n${post}`;
}
const mask = (cmds) => cmds.map((c) => {
  if (c.argv[0] === 'Q') return { ...c, argv: [c.argv[0], '<q>', ...c.argv.slice(2)] };
  if (c.argv[0] === 'Z') return { ...c, heredoc: '<h>' };
  return c;
});

test('S5: replacing a single-quoted argument or heredoc body changes nothing else', async () => {
  await forAll(
    (R) => ({
      pre: list(R), post: lineWithB(R), delim: R.pick(['E', "'E'"]),
      q1: quoted(R), q2: quoted(R), h1: body(R), h2: body(R),
    }),
    ({ pre, post, delim, q1, q2, h1, h2 }) => {
      const pa = parseShell(s5line({ pre, q: q1, h: h1, delim, post }), '/r');
      const pb = parseShell(s5line({ pre, q: q2, h: h2, delim, post }), '/r');
      const a = pa.commands, b = pb.commands;
      assert.deepEqual(mask(b), mask(a));
      assert.equal(pb.skipped, pa.skipped, 'skipped');
      assert.equal(a.filter((c) => c.argv[0] === 'Q').length, 1);
      assert.equal(a.filter((c) => c.argv[0] === 'Z').length, 1);
    },
    { runs: 500 },
  );
});

// ---- skipped ----

const UNSUPPORTED = ['echo $(Q)', 'A `Q`', 'x=1', 'g() { Q; }', 'echo $(cd /x; Q)', 'Q=1'];

test('skipped: lines built only from supported constructs skip nothing', async () => {
  await forAll(lineWithB, (c) => assert.equal(parseShell(c, '/r').skipped, 0, JSON.stringify(c)), { runs: 500 });
});

test('unsupported part: no Command from it, and skipped at least 1', async () => {
  await forAll(
    (R) => ({ c: lineWithB(R), u: R.pick(UNSUPPORTED), front: R.bool() }),
    ({ c, u, front }) => {
      const line = front ? `${u}; ${c}` : `${c}; ${u}`;
      const out = parseShell(line, '/r');
      assert.ok(out.skipped >= 1, JSON.stringify(line));
      assert.ok(!out.commands.some((x) => x.argv[0] === 'Q'), JSON.stringify(line));
    },
    { runs: 300 },
  );
});

// ---- argv and redirects (contract "Shell parser": quotes removed from argv and target) ----

const QUOTE = [(w) => w, (w) => `'${w}'`, (w) => `"${w}"`, (w) => `${w[0]}'${w.slice(1)}'`];
test('argv and redirects: quotes removed; redirect ops and targets kept in order', async () => {
  await forAll(
    (R) => ({
      words: R.list((r) => [r.pick(['a', 'x y', 'f.g', '-n']), r.int(QUOTE.length)], 0, 3),
      redirs: R.list((r) => [r.pick(['>', '>>', '<']), r.pick(['f', 'g h', 'a/b']), r.int(QUOTE.length)], 0, 2),
    }),
    ({ words, redirs }) => {
      const q = (w, k) => (w.includes(' ') && k === 0 ? `'${w}'` : QUOTE[k](w));
      const line = ['A', ...words.map(([w, k]) => q(w, k)), ...redirs.map(([op, t, k]) => `${op} ${q(t, k)}`)].join(' ');
      const [cmd, ...rest] = parseShell(line, '/r').commands;
      assert.equal(rest.length, 0);
      assert.deepEqual(cmd.argv, ['A', ...words.map(([w]) => w)]);
      assert.deepEqual(cmd.redirects, redirs.map(([op, target]) => ({ op, target })));
    },
    { runs: 300 },
  );
});
