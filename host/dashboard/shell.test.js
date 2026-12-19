// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// parseShell: spec "Shell parsing" directory-tracking table (cwd /r).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseShell } from './shell.js';

test('table: directory used for B', () => {
  const rows = [
    // [command, dir of B]
    ['cd a; B', '/r/a'],
    ['cd a && B', '/r/a'],
    ['cd a || B', '/r'],
    ['(cd a; X); B', '/r'],
    ['cd a & B', '/r'],
    ['cd a; cd -; B', '/r'],
    ['cd; B', '~'],
    ['source x; B', null],
    ['eval x; B', null],
    ['if X; then B; fi', null],
    ['for i in a; do B; done', null],
  ];
  for (const [command, dir] of rows) {
    const bs = parseShell(command, '/r').commands.filter((c) => c.argv[0] === 'B');
    assert.equal(bs.length, 1, command);
    assert.equal(bs[0].dir, dir, command);
  }
});
