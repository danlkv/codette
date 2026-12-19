// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// files filter: file findings from file ops, reported changed files and shell commands
// (doc/dashboard.contract.md "Filters", doc/dashboard.spec.md "Shell parsing" file table).
// All items run in cwd /r, home /h.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import files from './files.js';
import { items, sh, file, result } from '../helpers.test.js';

const analyze = (xs) => files.analyze(xs, { home: '/h' });
/** Findings of one shell command run in /r. */
const shell = (command, cwd = '/r') => analyze(items(sh('c', command, { cwd })));
const po = (fs) => fs.map((f) => [f.path, f.operation]);

test('name is files', () => assert.equal(files.name, 'files'));

// ---- declared file ops ----

for (const operation of ['read', 'update', 'write']) {
  test(`file op ${operation} on f -> /r/f, ${operation}, declared, dir = cwd`, () => {
    const [f, ...rest] = analyze(items(file('c', 'f', operation)));
    assert.equal(rest.length, 0);
    assert.equal(f.path, '/r/f');
    assert.equal(f.expression, 'f');
    assert.equal(f.dir, '/r');
    assert.equal(f.operation, operation);
    assert.equal(f.evidence, 'declared');
    assert.equal(f.line, 1);
    assert.equal(f.timestamp, 1000);
  });
}

test('file op with absolute path ignores cwd', () => {
  assert.deepEqual(po(analyze(items(file('c', '/x', 'read')))), [['/x', 'read']]);
});

test('file op with ~ path uses home', () => {
  assert.deepEqual(po(analyze(items(file('c', '~/x', 'read')))), [['/h/x', 'read']]);
});

test('file op with relative path and unknown cwd: path null, expression kept, still declared', () => {
  const [f] = analyze(items(file('c', 'f', 'read', { cwd: null })));
  assert.equal(f.path, null);
  assert.equal(f.expression, 'f');
  assert.equal(f.evidence, 'declared');
});

test('file op with an unresolvable expression stays declared', () => {
  const [f] = analyze(items(file('c', 'f*', 'write')));
  assert.equal(f.path, null);
  assert.equal(f.evidence, 'declared');
});

// ---- /dev/ targets ----

for (const command of ['echo x > /dev/null', 'echo x >> /dev/null', 'echo x | tee /dev/null']) {
  test(`${JSON.stringify(command)} -> no file finding`, () => assert.deepEqual(shell(command), []));
}

test('/dev/ exclusion is by path prefix, not substring', () => {
  assert.deepEqual(po(shell('echo x > /devx')), [['/devx', 'write']]);
  assert.deepEqual(po(shell('echo x > dev/f')), [['/r/dev/f', 'write']]);
});

test('tee with /dev/ and a real file keeps only the real file', () => {
  assert.deepEqual(po(shell('echo x | tee /dev/null f')), [['/r/f', 'write']]);
});

// ---- reported changed files ----

test('each changedFiles entry -> write, reported', () => {
  const got = analyze(items(sh('c', 'x'), result('c', '', { changedFiles: ['/r/f', '/r/g'] })));
  const reported = got.filter((f) => f.evidence === 'reported');
  assert.deepEqual(po(reported), [['/r/f', 'write'], ['/r/g', 'write']]);
  for (const f of reported) assert.equal(f.line, 2);
});

test('changedFiles null or empty gives no reported findings', () => {
  const got = analyze(items(sh('c', 'x'), result('c', ''), result('c', '', { changedFiles: [] })));
  assert.deepEqual(got.filter((f) => f.evidence === 'reported'), []);
});

// ---- shell file table ----

const table = [
  ['cat f', [['/r/f', 'read']]],
  ['grep p f', [['/r/f', 'read']]],
  ['grep -f g f', [['/r/g', 'read'], ['/r/f', 'read']]],
  [`cd a; sed -e 's/x/y/' f`, [['/r/a/f', 'read']]],
  [`sed -i 's/x/y/' f`, [['/r/f', 'read'], ['/r/f', 'update']]],
  ['echo x > f', [['/r/f', 'write']]],
  ['echo x >> f', [['/r/f', 'write']]],
  ['tee f', [['/r/f', 'write']]],
  ['cat f | tee g', [['/r/f', 'read'], ['/r/g', 'write']]],
  ['rm f', [['/r/f', 'delete']]],
  [`python3 <<E\nopen('f', 'w')\nE`, [['/r/f', 'write']]],
  [`python3 -c "open('f', 'w')"`, [['/r/f', 'write']]],
  [`python3 <<E\nPath('f').write_text('x')\nE`, [['/r/f', 'write']]],
  [`python3 <<E\nopen('f', 'x')\nE`, [['/r/f', 'create']]],
  [`python3 <<E\nopen('f', 'r+')\nE`, [['/r/f', 'read'], ['/r/f', 'update']]],
  [`python3 <<E\nPath('f').unlink()\nE`, [['/r/f', 'delete']]],
  [`python3 <<E\nos.remove('f')\nE`, [['/r/f', 'delete']]],
  ['echo hello', []],
];

for (const [command, expected] of table) {
  test(`shell ${JSON.stringify(command)} -> ${JSON.stringify(expected)}`, () => {
    const got = shell(command);
    const sort = (xs) => [...xs].map((x) => JSON.stringify(x)).sort();
    assert.deepEqual(sort(po(got)), sort(expected));
    for (const f of got) {
      assert.equal(f.evidence, 'inferred');
      assert.equal(f.line, 1);
      assert.equal(f.timestamp, 1000);
    }
  });
}

test('shell finding keeps expression and symbolic dir', () => {
  const [f] = shell('cd a; cat f');
  assert.equal(f.expression, 'f');
  assert.equal(f.dir, '/r/a');
  assert.equal(f.path, '/r/a/f');
});

test('cd with no argument resolves against home', () => {
  const [f] = shell('cd; cat f');
  assert.equal(f.dir, '~');
  assert.equal(f.path, '/h/f');
});

test('unknown directory keeps the finding without a path', () => {
  const got = shell('source x; cat f');
  assert.equal(got.length, 1);
  assert.equal(got[0].path, null);
  assert.equal(got[0].expression, 'f');
  assert.equal(got[0].dir, null);
  assert.equal(got[0].operation, 'read');
});

test('pipeline stage does not inherit cd from another stage', () => {
  assert.deepEqual(po(shell('cd a | cat f')), [['/r/f', 'read']]);
});

test('unresolvable redirect target -> no path, write, unresolved, expression kept', () => {
  const got = shell('echo x > f*');
  assert.equal(got.length, 1);
  assert.equal(got[0].path, null);
  assert.equal(got[0].operation, 'write');
  assert.equal(got[0].evidence, 'unresolved');
  assert.equal(got[0].expression, 'f*');
});

test('Python write to a computed name -> no path, write, unresolved', () => {
  const got = shell(`python3 <<E\nPath(name()).write_text('x')\nE`);
  assert.equal(got.length, 1);
  assert.equal(got[0].path, null);
  assert.equal(got[0].operation, 'write');
  assert.equal(got[0].evidence, 'unresolved');
});

for (const command of ['python3 f.py', `ssh o 'echo x > f'`]) {
  test(`${JSON.stringify(command)} -> no path, unknown, unresolved`, () => {
    const got = shell(command);
    assert.equal(got.length, 1);
    assert.equal(got[0].path, null);
    assert.equal(got[0].operation, 'unknown');
    assert.equal(got[0].evidence, 'unresolved');
  });
}

for (const command of [`sed --zz 's/x/y/' f`, 'grep --zz p f']) {
  test(`unknown option ${JSON.stringify(command)} gives no finding`, () => {
    assert.deepEqual(shell(command), []);
  });
}

test('command text inside a heredoc of a non-Python command gives no finding', () => {
  assert.deepEqual(shell('cat <<E\nrm f\nE'), []);
});
