// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// resolvePath: string-only resolution of an expression in a symbolic directory
// (doc/dashboard.contract.md "Path resolution").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePath } from './resolve.js';

const cases = [
  // [expression, dir, expected]
  ['~', '/r', '/h'],
  ['~/x', '/r', '/h/x'],
  ['/x', '/r', '/x'],
  ['x', '/r', '/r/x'],
  ['./x', '/r', '/r/x'],
  ['../x', '/r/a', '/r/x'],
  ['/a/./b/../c', '/r', '/a/c'],
  ['x/../y', '/r', '/r/y'],
  // symbolic dir with ~
  ['x', '~', '/h/x'],
  ['x', '~/a', '/h/a/x'],
  // dir not needed when null
  ['/x', null, '/x'],
  ['~/x', null, '/h/x'],
  // dir needed and null
  ['x', null, null],
  // pattern and expansion characters
  ['*', '/r', null],
  ['f?', '/r', null],
  ['f[0]', '/r', null],
  ['$F', '/r', null],
  ['/r/$F', '/r', null],
  ['`f`', '/r', null],
];

for (const [expr, dir, expected] of cases) {
  test(`resolvePath(${JSON.stringify(expr)}, ${JSON.stringify(dir)}) -> ${JSON.stringify(expected)}`, () => {
    assert.equal(resolvePath(expr, dir, '/h'), expected);
  });
}
