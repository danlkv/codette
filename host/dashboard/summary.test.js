// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// summarize and activity (doc/dashboard.contract.md "Summary").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, activity } from './summary.js';
import files from './filters/files.js';
import pushes from './filters/pushes.js';
import tasks from './filters/tasks.js';
import { items, prompt, reply, sh, bg, file, result, other, stop } from './helpers.test.js';

const MIN = 60_000;
const HOUR = 3_600_000;

const sum = (xs, now = 0) => summarize(xs, { id: 's', harness: 'h', home: '/h', now });

test('id and harness are passed through', () => {
  const s = sum(items(prompt('a')));
  assert.equal(s.id, 's');
  assert.equal(s.harness, 'h');
});

test('cwd is the first non-null item cwd', () => {
  assert.equal(sum(items(other('x', { cwd: null }), prompt('a', { cwd: '/x' }), prompt('b'))).cwd, '/x');
});

// ---- title ----

test('title is the text of the last ai-title item', () => {
  const s = sum(items(prompt('p'), other('ai-title', { text: 'a' }), other('ai-title', { text: 'b' })));
  assert.equal(s.title, 'b');
});

const ct = (t) => other('custom-title', { text: t });
const at = (t) => other('ai-title', { text: t });

test('title precedence: custom-title over ai-title over first prompt', () => {
  assert.equal(sum(items(prompt('p'), at('a'), ct('c'))).title, 'c');
  assert.equal(sum(items(prompt('p'), ct('c'), at('a'))).title, 'c');   // order does not matter
  assert.equal(sum(items(prompt('p'), ct('c'))).title, 'c');
  assert.equal(sum(items(prompt('p'), at('a'))).title, 'a');
  assert.equal(sum(items(ct('c'))).title, 'c');
});

test('title: last custom-title wins', () => {
  assert.equal(sum(items(ct('c'), at('a'), ct('d'))).title, 'd');
});

test('without ai-title, title is the first prompt', () => {
  const s = sum(items(prompt('<x>', { meta: true }), reply('r'), prompt('a'), prompt('b')));
  assert.equal(s.title, 'a');
});

test('first prompt of exactly 80 chars is kept whole', () => {
  assert.equal(sum(items(prompt('x'.repeat(80)))).title, 'x'.repeat(80));
});

test('first prompt longer than 80 chars is cut to 80', () => {
  assert.equal(sum(items(prompt('x'.repeat(81)))).title, 'x'.repeat(80));
});

test('no ai-title and no prompt -> empty title', () => {
  assert.equal(sum(items(reply('r'))).title, '');
});

// ---- times and prompts ----

test('startedAt and lastAt are first and last item timestamps', () => {
  const s = sum(items(prompt('a'), reply('b'), reply('c')));
  assert.equal(s.startedAt, 1000);
  assert.equal(s.lastAt, 3000);
});

test('prompts are the prompt finding timestamps', () => {
  const s = sum(items(prompt('a'), reply('b'), prompt('c', { sidechain: true }), prompt('d')));
  assert.deepEqual(s.prompts, [1000, 4000]);
});

test('files, pushes and tasks equal their filter findings', () => {
  const xs = items(
    file('c', 'f', 'write'),
    sh('d', 'git push o b'),
    bg('e', 'x'), result('e', '', { taskId: 't' }),
  );
  const s = sum(xs);
  assert.deepEqual(s.files, files.analyze(xs, { home: '/h' }));
  assert.deepEqual(s.pushes, pushes.analyze(xs, { home: '/h' }));
  assert.deepEqual(s.tasks, tasks.analyze(xs, { home: '/h' }));
});

// ---- dirs ----

test('dirs: changed-file dirs, latest first, unresolved (null) last, reads and unknowns excluded', () => {
  const xs = items(
    file('c', '/a/f', 'write'),     // 1000 /a
    file('c', '/b/f', 'read'),      // 2000 excluded: read
    file('c', '/c/f', 'update'),    // 3000 /c
    sh('c', 'echo x > f*'),         // 4000 null: unresolved write
    sh('c', 'python3 f.py'),        // 5000 excluded: unknown
    file('c', '/a/g', 'write'),     // 6000 /a again
  );
  assert.deepEqual(sum(xs).dirs, [
    { dir: '/a', lastAt: 6000 },
    { dir: '/c', lastAt: 3000 },
    { dir: null, lastAt: 4000 },
  ]);
});

test('startedAt and lastAt ignore null timestamps', () => {
  const s = sum(items(other('x', { timestamp: null }), prompt('a'), reply('b'), other('y', { timestamp: null })));
  assert.equal(s.startedAt, 2000);
  assert.equal(s.lastAt, 3000);
});

test('dirs empty when nothing changed', () => {
  assert.deepEqual(sum(items(file('c', '/a/f', 'read'))).dirs, []);
});

// ---- running ----

function taskItems() {
  // a: open; b: stopped. lastAt = 5000.
  return items(
    bg('c', 'x'), result('c', '', { taskId: 'a' }),
    bg('d', 'y'), result('d', '', { taskId: 'b' }),
    stop('s', 'b'),
  );
}

test('running: open tasks when lastAt is within 30 min of now', () => {
  const s = sum(taskItems(), 5000 + 29 * MIN);
  assert.deepEqual(s.running.map((t) => t.taskId), ['a']);
});

test('running: now - lastAt exactly 30 min is still running', () => {
  assert.deepEqual(sum(taskItems(), 5000 + 30 * MIN).running.map((t) => t.taskId), ['a']);
});

test('running: now - lastAt 30 min + 1 ms is not running', () => {
  assert.deepEqual(sum(taskItems(), 5000 + 30 * MIN + 1).running, []);
});

test('running: empty when lastAt is older than 30 min', () => {
  assert.deepEqual(sum(taskItems(), 5000 + 31 * MIN).running, []);
});

// ---- activity ----

test('activity counts prompts per UTC hour, ascending, zero hours omitted', () => {
  const xs = items(
    prompt('a', { timestamp: 10 * HOUR }),
    prompt('b', { timestamp: 11 * HOUR - 1 }),
    reply('r', { timestamp: 11 * HOUR }),
    prompt('<x>', { meta: true, timestamp: 11 * HOUR + 1 }),
    prompt('c', { sidechain: true, timestamp: 11 * HOUR + 2 }),
    prompt('d', { timestamp: 12 * HOUR + 5 }),
  );
  assert.deepEqual(activity(xs), [[10 * HOUR, 2], [12 * HOUR, 1]]);
});

test('activity of a transcript without prompts is empty', () => {
  assert.deepEqual(activity(items(reply('r'))), []);
});
