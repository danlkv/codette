// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// files filter: spec "Shell parsing" file-findings table (cwd /r, home /h).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import files from './files.js';
import { items, sh, file, result } from '../helpers.test.js';

const py = (code) => `python3 <<E\n${code}\nE`;

test('table: file findings (path, operation, evidence)', () => {
  const rows = [
    // [items, findings]
    [[file('c', 'f', 'read')], [['/r/f', 'read', 'declared']]],
    [[file('c', 'f', 'update')], [['/r/f', 'update', 'declared']]],
    [[file('c', 'f', 'write')], [['/r/f', 'write', 'declared']]],
    [[sh('c', 'x'), result('c', '', { changedFiles: ['/r/f', '/r/g'] })], [['/r/f', 'write', 'reported'], ['/r/g', 'write', 'reported']]],
    [[sh('c', 'cat f')], [['/r/f', 'read', 'inferred']]],
    [[sh('c', 'grep p f')], [['/r/f', 'read', 'inferred']]],
    [[sh('c', 'grep -f g f')], [['/r/g', 'read', 'inferred'], ['/r/f', 'read', 'inferred']]],
    [[sh('c', "cd a; sed -e 's/x/y/' f")], [['/r/a/f', 'read', 'inferred']]],
    [[sh('c', "sed -i 's/x/y/' f")], [['/r/f', 'read', 'inferred'], ['/r/f', 'update', 'inferred']]],
    [[sh('c', 'echo x > f')], [['/r/f', 'write', 'inferred']]],
    [[sh('c', 'echo x >> f')], [['/r/f', 'write', 'inferred']]],
    [[sh('c', 'tee f')], [['/r/f', 'write', 'inferred']]],
    [[sh('c', 'cat f | tee g')], [['/r/f', 'read', 'inferred'], ['/r/g', 'write', 'inferred']]],
    [[sh('c', 'rm f')], [['/r/f', 'delete', 'inferred']]],
    [[sh('c', py("open('f', 'w')"))], [['/r/f', 'write', 'inferred']]],
    [[sh('c', `python3 -c "open('f', 'w')"`)], [['/r/f', 'write', 'inferred']]],
    [[sh('c', py("Path('f').write_text('x')"))], [['/r/f', 'write', 'inferred']]],
    [[sh('c', py("open('f', 'x')"))], [['/r/f', 'create', 'inferred']]],
    [[sh('c', py("open('f', 'r+')"))], [['/r/f', 'read', 'inferred'], ['/r/f', 'update', 'inferred']]],
    [[sh('c', py("Path('f').unlink()"))], [['/r/f', 'delete', 'inferred']]],
    [[sh('c', py("os.remove('f')"))], [['/r/f', 'delete', 'inferred']]],
    [[sh('c', 'echo x > *.txt')], [[null, 'write', 'unresolved']]],
    [[sh('c', py("Path(name()).write_text('x')"))], [[null, 'write', 'unresolved']]],
    [[sh('c', 'python3 script.py')], [[null, 'unknown', 'unresolved']]],
    [[sh('c', "ssh h 'echo x > f'")], [[null, 'unknown', 'unresolved']]],
    [[sh('c', 'echo hello')], []],
  ];
  const sort = (xs) => xs.map((x) => JSON.stringify(x)).sort();
  for (const [xs, want] of rows) {
    const got = files.analyze(items(...xs), { home: '/h' });
    assert.deepEqual(sort(got.map((f) => [f.path, f.operation, f.evidence])), sort(want), xs.map((x) => x.op?.command ?? x.kind).join(' / '));
  }
});
