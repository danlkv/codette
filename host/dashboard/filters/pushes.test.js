// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// pushes filter: spec "Shell parsing" push-findings table (cwd /r).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pushes from './pushes.js';
import { items, sh, result } from '../helpers.test.js';

test('table: push findings', () => {
  const ok = '   abc..def  b -> b';
  const rejected = ' ! [rejected]        b -> b (non-fast-forward)';
  const rows = [
    // [command, tool output or null, findings (listed fields only)]
    ['git push o b', null, [{ remote: 'o', branch: 'b', status: 'attempted', evidence: 'inferred', force: false, delete: false, tag: null }]],
    ['git -C ../x push o HEAD:refs/heads/b', null, [{ remote: 'o', branch: 'b', dir: '/x' }]],
    ['git push o b1 +b2:c', null, [{ branch: 'b1', force: false }, { branch: 'c', force: true }]],
    ['git push --force-with-lease o b', null, [{ remote: 'o', branch: 'b', force: true }]],
    ['git push', null, [{ remote: null, branch: null, status: 'attempted' }]],
    ['git push --dry-run o b', null, [{ status: 'dry_run' }]],
    ['git push --delete o b', null, [{ branch: 'b', delete: true }]],
    ['git push o tag v1', null, [{ tag: 'v1', branch: null }]],
    ['glab mr create --source-branch b --fill', null, [{ branch: 'b', status: 'attempted' }]],
    ['glab mr create --source-branch b --push', null, [{ branch: 'b', status: 'attempted' }]],
    ['glab mr create --source-branch b', null, []],
    ['glab mr list', null, []],
    ['echo "git push o b"', null, []],
    ['cat <<E\ngit push o b\nE', null, []],
    ['git push o b', ok, [{ status: 'succeeded', evidence: 'reported', commit: 'def' }]],
    ['git push o b', rejected, [{ status: 'rejected', evidence: 'reported' }]],
  ];
  for (const [command, output, want] of rows) {
    const xs = output === null ? items(sh('c', command)) : items(sh('c', command), result('c', output));
    const got = pushes.analyze(xs, { home: '/h' });
    assert.deepEqual(got.map((f, i) => Object.fromEntries(Object.keys(want[i] ?? {}).map((k) => [k, f[k]]))), want, command);
  }
});
