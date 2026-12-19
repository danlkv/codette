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

const ct = (t) => other('custom-title', { text: t });
const at = (t) => other('ai-title', { text: t });
const mixed = items(file('c', 'f', 'write'), sh('d', 'git push o b'), bg('e', 'x'), result('e', '', { taskId: 't' }));

test('table: SessionSummary fields', () => {
  const rows = [
    // [field, items, expected]
    ['id', items(prompt('a')), 's'],
    ['harness', items(prompt('a')), 'h'],
    ['cwd', items(other('x', { cwd: null }), prompt('a', { cwd: '/x' }), prompt('b')), '/x'],
    ['title', items(prompt('p'), at('a'), ct('c'), at('b'), ct('d')), 'd'],
    ['title', items(prompt('p'), at('a'), at('b')), 'b'],
    ['title', items(prompt('<x>', { meta: true }), prompt('x'.repeat(81)), prompt('b')), 'x'.repeat(80)],
    ['title', items(reply('r')), ''],
    ['startedAt', items(other('x', { timestamp: null }), prompt('a'), reply('b'), other('y', { timestamp: null })), 2000],
    ['lastAt', items(other('x', { timestamp: null }), prompt('a'), reply('b'), other('y', { timestamp: null })), 3000],
    ['prompts', items(prompt('a', { timestamp: 5 }), reply('b'), prompt('c', { sidechain: true }), prompt('d', { timestamp: 2 }), prompt('e', { timestamp: null })), [2, 5]],
    ['files', mixed, files.analyze(mixed, { home: '/h' })],
    ['pushes', mixed, pushes.analyze(mixed, { home: '/h' })],
    ['tasks', mixed, tasks.analyze(mixed, { home: '/h' })],
  ];
  for (const [field, xs, want] of rows) {
    const s = summarize(xs, { id: 's', harness: 'h', home: '/h' });
    assert.deepEqual(s[field], want, field);
  }
});
