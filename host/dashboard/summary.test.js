// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// summarize: contract "Summary" SessionSummary field table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './summary.js';
import files from './filters/files.js';
import pushes from './filters/pushes.js';
import tasks from './filters/tasks.js';
import { items, prompt, reply, sh, bg, file, result, other } from './helpers.test.js';

const MIN = 60_000;
const ct = (t) => other('custom-title', { text: t });
const at = (t) => other('ai-title', { text: t });
const mixed = items(file('c', 'f', 'write'), sh('d', 'git push o b'), bg('e', 'x'), result('e', '', { taskId: 't' }));
const dirsInput = items(
  file('c', '/a/f', 'write'), file('c', '/b/f', 'read'), file('c', '/c/f', 'update'),
  sh('c', 'echo x > f*'), sh('c', 'python3 f.py'), file('c', '/a/g', 'write'),
);

test('table: SessionSummary fields', () => {
  const rows = [
    // [field, items, now, expected]
    ['id', items(prompt('a')), 0, 's'],
    ['harness', items(prompt('a')), 0, 'h'],
    ['cwd', items(other('x', { cwd: null }), prompt('a', { cwd: '/x' }), prompt('b')), 0, '/x'],
    ['title', items(prompt('p'), at('a'), ct('c'), at('b'), ct('d')), 0, 'd'],
    ['title', items(prompt('p'), at('a'), at('b')), 0, 'b'],
    ['title', items(prompt('<x>', { meta: true }), prompt('x'.repeat(81)), prompt('b')), 0, 'x'.repeat(80)],
    ['title', items(reply('r')), 0, ''],
    ['startedAt', items(other('x', { timestamp: null }), prompt('a'), reply('b'), other('y', { timestamp: null })), 0, 2000],
    ['lastAt', items(other('x', { timestamp: null }), prompt('a'), reply('b'), other('y', { timestamp: null })), 0, 3000],
    ['prompts', items(prompt('a'), reply('b'), prompt('c', { sidechain: true }), prompt('d')), 0, [1000, 4000]],
    ['files', mixed, 0, files.analyze(mixed, { home: '/h' })],
    ['pushes', mixed, 0, pushes.analyze(mixed, { home: '/h' })],
    ['tasks', mixed, 0, tasks.analyze(mixed, { home: '/h' })],
    ['dirs', dirsInput, 0, [{ dir: '/a', lastAt: 6000 }, { dir: '/c', lastAt: 3000 }, { dir: null, lastAt: 4000 }]],
    ['running', mixed, 4000 + 30 * MIN, tasks.analyze(mixed, { home: '/h' })],
    ['running', mixed, 4000 + 30 * MIN + 1, []],
  ];
  for (const [field, xs, now, want] of rows) {
    const s = summarize(xs, { id: 's', harness: 'h', home: '/h', now });
    assert.deepEqual(s[field], want, field);
  }
});
