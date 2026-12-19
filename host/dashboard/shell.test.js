// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// parseShell: commands, argv, redirects, heredocs and symbolic directory
// (doc/dashboard.contract.md "Shell parser", doc/dashboard.spec.md "Shell parsing").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseShell } from './shell.js';

const cmds = (command, dir = '/r') => parseShell(command, dir).commands;
/** The one command whose argv[0] is `name`. */
function named(command, name, dir = '/r') {
  const found = cmds(command, dir).filter((c) => c.argv[0] === name);
  assert.equal(found.length, 1, `${name} in ${JSON.stringify(command)}`);
  return found[0];
}
const dirOf = (command, dir = '/r') => named(command, 'B', dir).dir;

// ---- directory table (spec), cwd /r ----

test('cd a; B -> /r/a', () => assert.equal(dirOf('cd a; B'), '/r/a'));
test('cd a && B -> /r/a', () => assert.equal(dirOf('cd a && B'), '/r/a'));
test('cd a || B -> /r', () => assert.equal(dirOf('cd a || B'), '/r'));
test('(cd a; X); B -> /r, X runs in /r/a', () => {
  assert.equal(dirOf('(cd a; X); B'), '/r');
  assert.equal(named('(cd a; X); B', 'X').dir, '/r/a');
});
test('cd a & B -> /r', () => assert.equal(dirOf('cd a & B'), '/r'));
test('cd a; cd -; B -> /r', () => assert.equal(dirOf('cd a; cd -; B'), '/r'));
test('cd; B -> ~', () => assert.equal(dirOf('cd; B'), '~'));
test('source x; B -> unknown', () => assert.equal(dirOf('source x; B'), null));
test('eval x; B -> unknown', () => assert.equal(dirOf('eval x; B'), null));
test('B inside if -> unknown', () => assert.equal(dirOf('if X; then B; fi'), null));
test('B inside for -> unknown', () => assert.equal(dirOf('for i in a; do B; done'), null));

// ---- directory forms ----

test('cd with absolute and ~ targets', () => {
  assert.equal(dirOf('cd /x; B'), '/x');
  assert.equal(dirOf('cd ~/x; B'), '~/x');
});
test('cd .. goes to parent', () => assert.equal(dirOf('cd ..; B', '/r/a'), '/r'));
test('plain command keeps input dir', () => assert.equal(dirOf('B'), '/r'));
test('newline separates commands like ;', () => assert.equal(dirOf('cd a\nB'), '/r/a'));
test('unknown input dir stays unknown; absolute cd makes it known', () => {
  assert.equal(dirOf('B', null), null);
  assert.equal(dirOf('cd /x; B', null), '/x');
});

// ---- pipelines ----

test('pipeline stages each get their own copy of the directory', () => {
  assert.equal(dirOf('cd a | B'), '/r');
  assert.equal(named('cd a; A | B', 'A').dir, '/r/a');
  assert.equal(dirOf('cd a; A | B'), '/r/a');
});

// ---- argv, quotes, redirects, heredoc ----

test('argv splits on whitespace and removes quotes', () => {
  assert.deepEqual(named(`A 'x y' "z" w`, 'A').argv, ['A', 'x y', 'z', 'w']);
});

test('plain command has no redirects and heredoc null', () => {
  const c = named('A x', 'A');
  assert.deepEqual(c.redirects, []);
  assert.equal(c.heredoc, null);
});

test('redirect ops >, >>, < with targets; not in argv', () => {
  for (const op of ['>', '>>', '<']) {
    const c = named(`A x ${op} f`, 'A');
    assert.deepEqual(c.argv, ['A', 'x'], op);
    assert.deepEqual(c.redirects, [{ op, target: 'f' }], op);
  }
});

test('redirect target has quotes removed', () => {
  assert.deepEqual(named(`A > 'f g'`, 'A').redirects, [{ op: '>', target: 'f g' }]);
});

test('heredoc body is kept in heredoc and not parsed as commands', () => {
  const all = cmds('A <<E\nB x\nE');
  assert.deepEqual(all.map((c) => c.argv[0]), ['A']);
  assert.ok(all[0].heredoc.includes('B x'));
});

test('quoted heredoc delimiter works the same', () => {
  const all = cmds(`A <<'E'\nB x\nE`);
  assert.deepEqual(all.map((c) => c.argv[0]), ['A']);
  assert.ok(all[0].heredoc.includes('B x'));
});

test('quoted separators do not split commands', () => {
  assert.deepEqual(cmds(`A 'x; B'`).map((c) => c.argv[0]), ['A']);
});

// ---- not handled ----

test('command substitution gives no Command for its content', () => {
  assert.ok(!cmds('A $(B)').some((c) => c.argv[0] === 'B'));
});

test('shell function body gives no Command', () => {
  assert.ok(!cmds('g() { B; }; g').some((c) => c.argv[0] === 'B'));
});
