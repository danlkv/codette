// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// pushes filter: push findings from shell commands and git's output in tool results
// (doc/dashboard.contract.md "Filters", doc/dashboard.spec.md "Shell parsing" push table).
// All items run in cwd /r.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pushes from './pushes.js';
import { items, sh, result } from '../helpers.test.js';

const analyze = (xs) => pushes.analyze(xs, { home: '/h' });
const shell = (command) => analyze(items(sh('c', command)));
const only = (command) => {
  const got = shell(command);
  assert.equal(got.length, 1, JSON.stringify(got));
  return got[0];
};
const withOutput = (command, output) => analyze(items(sh('c', command), result('c', output)));

test('name is pushes', () => assert.equal(pushes.name, 'pushes'));

test('git push o b -> o, b, attempted, inferred, defaults', () => {
  const f = only('git push o b');
  assert.equal(f.remote, 'o');
  assert.equal(f.branch, 'b');
  assert.equal(f.tag, null);
  assert.equal(f.force, false);
  assert.equal(f.delete, false);
  assert.equal(f.status, 'attempted');
  assert.equal(f.evidence, 'inferred');
  assert.equal(f.commit, null);
  assert.equal(f.dir, '/r');
  assert.equal(f.line, 1);
  assert.equal(f.timestamp, 1000);
});

test('git -C ../x push o HEAD:refs/heads/b -> o, b, dir /x', () => {
  const f = only('git -C ../x push o HEAD:refs/heads/b');
  assert.equal(f.remote, 'o');
  assert.equal(f.branch, 'b');
  assert.equal(f.dir, '/x');
});

test('cd before push sets dir', () => assert.equal(only('cd a; git push o b').dir, '/r/a'));

test('unknown directory keeps the push with dir null', () => {
  assert.equal(only('source x; git push o b').dir, null);
});

test('git push o b +c:d -> b without force; d with force', () => {
  const got = shell('git push o b +c:d');
  assert.deepEqual(got.map((f) => [f.remote, f.branch, f.force]), [['o', 'b', false], ['o', 'd', true]]);
});

for (const flag of ['--force-with-lease', '--force', '-f']) {
  test(`git push ${flag} o b -> force`, () => {
    const f = only(`git push ${flag} o b`);
    assert.equal(f.branch, 'b');
    assert.equal(f.force, true);
  });
}

test('bare git push -> remote and branch unknown, attempted', () => {
  const f = only('git push');
  assert.equal(f.remote, null);
  assert.equal(f.branch, null);
  assert.equal(f.status, 'attempted');
});

test('git push --dry-run o b -> dry_run', () => assert.equal(only('git push --dry-run o b').status, 'dry_run'));

test('git push --delete o b -> b, delete', () => {
  const f = only('git push --delete o b');
  assert.equal(f.branch, 'b');
  assert.equal(f.delete, true);
});

test('git push o tag t -> tag t, no branch', () => {
  const f = only('git push o tag t');
  assert.equal(f.tag, 't');
  assert.equal(f.branch, null);
});

for (const flag of ['--fill', '--push']) {
  test(`glab mr create --source-branch b ${flag} -> b, attempted`, () => {
    const f = only(`glab mr create --source-branch b ${flag}`);
    assert.equal(f.branch, 'b');
    assert.equal(f.status, 'attempted');
  });
}

for (const command of [
  'glab mr create --source-branch b',
  'glab mr list',
  'echo "git push o b"',
  'cat <<E\ngit push o b\nE',
  'git status',
]) {
  test(`${JSON.stringify(command)} -> no push`, () => assert.deepEqual(shell(command), []));
}

// ---- status from tool result ----

test('success row in result -> succeeded, reported, commit', () => {
  const [f] = withOutput('git push o b', 'To o\n   abc..def  b -> b\n');
  assert.equal(f.status, 'succeeded');
  assert.equal(f.evidence, 'reported');
  assert.equal(f.commit, 'def');
});

test('rejected row in result -> rejected, reported', () => {
  const [f] = withOutput('git push o b', 'To o\n ! [rejected]        b -> b (non-fast-forward)\n');
  assert.equal(f.status, 'rejected');
  assert.equal(f.evidence, 'reported');
});

test('row for another branch leaves status attempted', () => {
  const [f] = withOutput('git push o b', 'To o\n   abc..def  c -> c\n');
  assert.equal(f.status, 'attempted');
  assert.equal(f.evidence, 'inferred');
});

test('result of a different call does not set status', () => {
  const [f] = analyze(items(sh('c', 'git push o b'), result('d', '   abc..def  b -> b\n')));
  assert.equal(f.status, 'attempted');
});

test('a row matching several pushes is assigned to none', () => {
  const got = withOutput('git push o b; git push o b', '   abc..def  b -> b\n');
  assert.equal(got.length, 2);
  for (const f of got) assert.equal(f.status, 'attempted');
});
