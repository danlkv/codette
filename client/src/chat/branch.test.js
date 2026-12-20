// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeBranch } from './branch.js';

const rec = (uuid, parentUuid, extra = {}) => JSON.stringify({ uuid, parentUuid, ...extra });
const ids = (lines) => lines.map((l) => JSON.parse(l).uuid ?? JSON.parse(l).type);

test('a rewound branch is dropped; the branch ending at the last record stays', () => {
  const lines = [rec('a', null), rec('b', 'a'), rec('x', 'b'), rec('y', 'x'), rec('c', 'b'), rec('d', 'c')];
  assert.deepEqual(ids(activeBranch(lines)), ['a', 'b', 'c', 'd']);
});

test('a compaction record continues through its logical parent', () => {
  const lines = [rec('a', null), rec('b', null, { logicalParentUuid: 'a' }), rec('c', 'b')];
  assert.deepEqual(ids(activeBranch(lines)), ['a', 'b', 'c']);
});

test('records without an id are kept, and a page starting mid-file keeps its records', () => {
  const title = JSON.stringify({ type: 'ai-title' });
  const lines = [rec('m', 'outside'), title, rec('n', 'm')];
  assert.deepEqual(ids(activeBranch(lines)), ['m', 'ai-title', 'n']);
});

test('a linear file is unchanged', () => {
  const lines = [rec('a', null), 'not json', rec('b', 'a')];
  assert.deepEqual(activeBranch(lines), lines);
});
