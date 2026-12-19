// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// prompts filter: one finding per user message that is not meta and not sidechain
// (doc/dashboard.contract.md "Filters").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import prompts from './prompts.js';
import * as index from './index.js';
import { items, prompt, reply, sh, result, notification, other } from '../helpers.test.js';

const analyze = (xs) => prompts.analyze(xs, { home: '/h' });

test('filters index exports the four filters as filters and as default', () => {
  assert.ok(Array.isArray(index.filters));
  assert.deepEqual(index.default, index.filters);
  assert.deepEqual(index.filters.map((f) => f.name).sort(), ['files', 'prompts', 'pushes', 'tasks']);
});

test('name is prompts', () => assert.equal(prompts.name, 'prompts'));

test('counts only non-meta, non-sidechain user messages, with line and timestamp', () => {
  const xs = items(
    prompt('a'),                         // 1 yes
    reply('a'),                          // 2 assistant
    prompt('<x>', { meta: true }),       // 3 meta
    prompt('a', { sidechain: true }),    // 4 sidechain
    sh('c', 'x'),                        // 5 tool call
    result('c', 'x'),                    // 6 tool result
    notification('t', 's'),              // 7 notification (meta)
    other('ai-title', { text: 'a' }),    // 8 other
    prompt('b'),                         // 9 yes
  );
  const got = analyze(xs);
  assert.deepEqual(got.map((f) => [f.line, f.timestamp]), [[1, 1000], [9, 9000]]);
});

test('empty transcript gives no findings', () => assert.deepEqual(analyze([]), []));
