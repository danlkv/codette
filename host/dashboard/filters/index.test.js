// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Filters: contract "Filters" name -> finding-fields table, over the exported list.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import filtersDefault, { filters } from './index.js';
import { items, prompt, sh, bg, file, result } from '../helpers.test.js';

test('table: filter name -> finding fields', () => {
  const rows = [
    // [name, fields besides line and timestamp]
    ['prompts', []],
    ['files', ['path', 'expression', 'dir', 'operation', 'evidence']],
    ['pushes', ['remote', 'branch', 'tag', 'force', 'delete', 'status', 'evidence', 'commit', 'dir']],
    ['tasks', ['taskId', 'kind', 'label', 'startedAt', 'endedAt', 'endReason']],
  ];
  assert.equal(filtersDefault, filters);
  assert.deepEqual(filters.map((f) => f.name).sort(), rows.map(([n]) => n).sort());
  const xs = items(prompt('a'), file('c', 'f', 'write'), sh('d', 'git push o b'), bg('e', 'x'), result('e', '', { taskId: 't' }));
  for (const [name, fields] of rows) {
    const found = filters.find((f) => f.name === name).analyze(xs, { home: '/h' });
    assert.ok(found.length > 0, name);
    for (const f of found) {
      for (const k of ['line', 'timestamp', ...fields]) assert.ok(k in f, `${name}.${k}`);
    }
  }
});
