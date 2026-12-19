// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Filter invariants F1-F4 (doc/dashboard.contract.md "Invariants") and the
// tracking-row fix, on generated tool-call / result sequences.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import files from './files.js';
import pushes from './pushes.js';
import tasks from './tasks.js';
import prompts from './prompts.js';
import { resolvePath } from '../resolve.js';
import { forAll } from '../prop.test.js';
import {
  items, prompt, reply, call, sh, bg, file, task, stop, result, notification, other,
} from '../helpers.test.js';

const ALL = [files, pushes, tasks, prompts];
const HOME = { home: '/h' };

// ---- generators ----

const EXPRS = ['f', 'g', './f', '../f', 'a/f', '/f', '~/f', 'f*', '$F', '/dev/null'];
const CWDS = ['/r', '/r/a', null];
const CD = ['a', '..', '/x', '~/x', ''];

function fileCmd(R) {
  const e = R.pick(EXPRS);
  return R.pick([
    `cat ${e}`, `grep p ${e}`, `grep -f ${e} g`, `sed -i 's/x/y/' ${e}`, `sed -e 's/x/y/' ${e}`,
    `echo x > ${e}`, `echo x >> ${e}`, `tee ${e}`, `cat f | tee ${e}`, `rm ${e}`,
    `python3 -c "open('${e}', 'w')"`, `python3 <<E\nopen('${e}', 'r+')\nE`, 'python3 f.py', 'echo x',
  ]);
}
const withPrefix = (R, cmd) => R.pick(['', `cd ${R.pick(CD)}; `.replace('cd ; ', 'cd; '), 'source x; ', 'A | ']) + cmd;

const REFS = ['b', 'c', '+b', 'b:c', '+c:b', 'HEAD:refs/heads/b', 'tag t'];
const FLAGS = ['--dry-run', '-f', '--force-with-lease', '--delete'];
function pushCmd(R, { dryRun = R.bool(0.3), withRemote = false } = {}) {
  const flags = R.shuffle(FLAGS.filter((f) => f !== '--dry-run')).slice(0, R.int(2));
  if (dryRun) flags.push('--dry-run');
  const refs = R.list((r) => r.pick(REFS), 0, 2);
  const remote = withRemote || refs.length || R.bool() ? ['o'] : [];
  const git = R.pick(['git', 'git -C ../x']);
  return [git, 'push', ...R.shuffle(flags), ...remote, ...refs].join(' ');
}

const ROWS = [
  '   abc..def  b -> b', '   abc..def  c -> c', ' ! [rejected]        b -> b (non-fast-forward)',
  ' = [up to date]      c -> c', ' * [new branch]      b -> b', ' + abc...def b -> b (forced update)',
  'Everything up-to-date',
];
const TRACKING = ['   abc..def  b -> o/b', '   abc..def  c -> o/c', ' * [new branch]      b -> o/b'];
const NOISE = ['To o', 'x', 'ok', 'a b', ''];
const output = (R, rows = [...ROWS, ...TRACKING]) => R.list((r) => r.pick(r.bool(0.6) ? rows : NOISE), 0, 4).join('\n');

/** One generated tool call (fresh id) with an optional result. */
function step(R, i) {
  const id = `c${i}`;
  const cwd = R.pick(CWDS);
  switch (R.int(9)) {
    case 0: return [file(id, R.pick(EXPRS), R.pick(['read', 'update', 'write']), { cwd })];
    case 1: case 2: return [sh(id, withPrefix(R, fileCmd(R)), { cwd }),
      result(id, output(R), { changedFiles: R.bool(0.3) ? R.list((r) => r.pick(['/r/f', '/x/g']), 1, 2) : null })];
    case 3: return [sh(id, withPrefix(R, pushCmd(R)), { cwd }), result(id, output(R))];
    case 4: return [task(id, R.pick(['subagent', 'watch']), 'd'), result(id, '', { taskId: R.pick(['a', 'b', 'k']) })];
    case 5: return [bg(id, 'x'), result(id, '', { taskId: R.pick(['a', 'b', 'k', null]) })];
    case 6: return [stop(id, R.pick(['a', 'b', 'k']))];
    case 7: return [R.pick([prompt('p'), reply('r'), prompt('<x>', { meta: true })])];
    default: return [call(id, { type: 'none' })];
  }
}
const sequence = (R, max = 8) => Array.from({ length: R.int(max + 1) }, (_, i) => step(R, i)).flat();

const byLine = (fs, maxLine) => fs.filter((f) => f.line <= maxLine);
const norm = (fs) => fs.map((f) => JSON.stringify(f)).sort();

// ---- F1 ----

test('F1: every file finding path is null or resolvePath(expression, dir, home)', async () => {
  await forAll((R) => sequence(R, 10), (seq) => {
    for (const f of files.analyze(items(...seq), HOME)) {
      if (f.path !== null) assert.equal(f.path, resolvePath(f.expression, f.dir, '/h'), JSON.stringify(f));
    }
  }, { runs: 400 });
});

// ---- F2 ----

/** A call unrelated to everything before it: fresh call id, fresh task id. */
function unrelated(R) {
  const id = 'u';
  const cwd = R.pick(CWDS);
  return R.pick([
    () => [sh(id, withPrefix(R, R.bool() ? fileCmd(R) : pushCmd(R)), { cwd }), result(id, output(R), { changedFiles: R.bool() ? ['/r/f'] : null })],
    () => [file(id, R.pick(EXPRS), R.pick(['read', 'update', 'write']), { cwd }), result(id, 'x')],
    () => [task(id, 'subagent', 'd'), result(id, '', { taskId: 'new' })],
    () => [bg(id, 'x'), result(id, '', { taskId: 'new' })],
    () => [stop(id, 'new'), result(id, '')],
    () => [call(id, { type: 'none' }), result(id, output(R))],
  ])();
}

test('F2: appending an unrelated call and result never changes earlier findings', async () => {
  await forAll((R) => ({ seq: sequence(R), extra: unrelated(R) }), ({ seq, extra }) => {
    const before = items(...seq);
    const after = items(...seq, ...extra);
    for (const f of ALL) {
      assert.deepEqual(norm(byLine(f.analyze(after, HOME), seq.length)), norm(f.analyze(before, HOME)), f.name);
    }
  }, { runs: 400 });
});

test('F2: a push whose call has any other command besides cd stays attempted or dry_run', async () => {
  const OTHER = ['echo x', 'git status', 'cat f', 'A | Y', 'git push o c', '(A)', 'source x', 'echo $(x)', 'x=1', 'A `x`'];
  await forAll(
    (R) => {
      const others = R.list((r) => r.pick(OTHER), 1, 2);
      const cds = R.list((r) => `cd ${r.pick(['a', '/x', '..'])}`, 0, 2);
      const parts = R.shuffle([...cds, ...others]);
      parts.splice(R.int(parts.length + 1), 0, pushCmd(R));
      return { cmd: parts.join(R.pick(['; ', ' && ', '\n'])), out: output(R, ROWS) };
    },
    ({ cmd, out }) => {
      for (const f of pushes.analyze(items(sh('c', cmd), result('c', out)), HOME)) {
        assert.ok(['attempted', 'dry_run'].includes(f.status), f.status);
        assert.equal(f.evidence, 'inferred');
        assert.equal(f.commit, null);
      }
    },
    { runs: 500 },
  );
});

// ---- F3 ----

const isRow = (l) => l.includes(' -> ') || l === 'Everything up-to-date';

test('F3: status rows assign at most one push each; dry runs stay dry_run; reported statuses', async () => {
  await forAll(
    (R) => R.list((r) => ({ dry: r.bool(0.3), prefix: r.pick(['', 'cd a; ', 'A; ']), out: output(r) }), 1, 4)
      .map((c) => ({ ...c, cmd: c.prefix + pushCmd(R, { dryRun: c.dry }) })),
    (calls) => {
      const xs = items(...calls.flatMap((c, i) => [sh(`c${i}`, c.cmd), result(`c${i}`, c.out)]));
      const found = pushes.analyze(xs, HOME);
      calls.forEach((c, i) => {
        const mine = found.filter((f) => f.line === 2 * i + 1);
        const rows = c.out.split('\n').filter(isRow).length;
        assert.ok(mine.filter((f) => f.evidence === 'reported').length <= rows, `call ${i}: more reported than rows`);
        if (c.dry) for (const f of mine) assert.equal(f.status, 'dry_run', `call ${i}`);
      });
      for (const f of found) {
        if (['succeeded', 'rejected', 'up_to_date'].includes(f.status)) assert.equal(f.evidence, 'reported');
      }
    },
    { runs: 500 },
  );
});

test('F3: a status row whose ref names several pushes of the call sets none of them', async () => {
  await forAll(
    (R) => ({ specs: R.list((r) => r.pick(['b', 'c', 'x:b', '+y:b', 'c:c']), 1, 4), name: R.pick(['b', 'c']) }),
    ({ specs, name }) => {
      const found = pushes.analyze(items(sh('c', `git push o ${specs.join(' ')}`), result('c', `   abc..def  ${name} -> ${name}`)), HOME);
      const named = found.filter((f) => f.branch === name);
      if (named.length >= 2) for (const f of named) assert.equal(f.evidence, 'inferred', JSON.stringify(f));
      if (named.length === 1) assert.equal(named[0].status, 'succeeded');
    },
    { runs: 300 },
  );
});

// ---- F4 ----

const IDS = ['a', 'b', 'k'];
function taskStep(R, i) {
  const id = `c${i}`;
  switch (R.int(6)) {
    case 0: return [task(id, R.pick(['subagent', 'watch']), 'd'), result(id, '', { taskId: R.pick(IDS) })];
    case 1: return [bg(id, 'x'), result(id, '', { taskId: R.pick(IDS) })];
    case 2: return [stop(id, R.pick(IDS))];
    case 3: return [notification(R.pick(IDS), R.pick(['completed', 'failed', 'killed']))];
    case 4: { const t = R.pick(IDS); return [other('queue-operation', { notification: { taskId: t, status: 'completed' } })]; }
    default: return [prompt('p')];
  }
}
test('F4: unique task ids; endedAt null iff endReason null; later end events change no ended task', async () => {
  await forAll(
    (R) => ({ seq: Array.from({ length: R.range(1, 12) }, (_, i) => taskStep(R, i)).flat(), r: R.int(1e9) }),
    ({ seq, r }) => {
      const found = tasks.analyze(items(...seq), HOME);
      const ids = found.map((f) => f.taskId);
      assert.equal(new Set(ids).size, ids.length, 'duplicate taskId');
      for (const f of found) assert.equal(f.endedAt === null, f.endReason === null, JSON.stringify(f));
      const ended = found.filter((f) => f.endedAt !== null);
      if (!ended.length) return;
      // Deterministic extra end events from the recorded seed r.
      let k = r;
      const pick = (arr) => arr[(k = (k * 1103515245 + 12345) >>> 0) % arr.length];
      const extra = ended.flatMap((f, i) => [
        stop(`e${i}`, f.taskId),
        notification(f.taskId, pick(['completed', 'failed'])),
        other('queue-operation', { notification: { taskId: f.taskId, status: pick(['completed', 'x']) } }),
      ]);
      const again = tasks.analyze(items(...seq, ...extra), HOME);
      for (const f of ended) assert.deepEqual(again.find((g) => g.taskId === f.taskId), f);
    },
    { runs: 500 },
  );
});

// ---- file-finding rules without a table (spec "Filter practices", "Shell parsing") ----

test('files: evidence follows the source (file tool declared, result reported, shell inferred or unresolved)', async () => {
  await forAll((R) => sequence(R, 10), (seq) => {
    const xs = items(...seq);
    for (const f of files.analyze(xs, HOME)) {
      const it = xs[f.line - 1];
      const want = it.kind === 'tool_result' ? 'reported' : it.op.type === 'file' ? 'declared' : f.path ? 'inferred' : 'unresolved';
      assert.equal(f.evidence, want, JSON.stringify(f));
    }
  }, { runs: 400 });
});

test('files: redirects and tee to /dev/ give no finding', async () => {
  await forAll(
    (R) => R.list((r) => r.pick([
      () => `echo x ${r.pick(['>', '>>'])} /dev/${r.pick(['null', 'stderr', 'x/y'])}`,
      () => `A | tee /dev/${r.pick(['null', 'tty'])}`,
      () => fileCmd(r).replace('/dev/null', 'f'),
    ])(), 1, 4).join('; '),
    (cmd) => {
      for (const f of files.analyze(items(sh('c', cmd)), HOME)) assert.ok(!f.path?.startsWith('/dev/'), JSON.stringify(f));
    },
    { runs: 300 },
  );
});

test('files: an option the parser does not know gives no finding for that command', async () => {
  await forAll(
    (R) => ({ cmd: R.pick(['cat', 'grep p', "sed -e 's/x/y/'", "sed -i 's/x/y/'", 'tee', 'rm']), at: R.int(2), e: R.pick(['f', '/f', 'a/f']), opt: R.pick(['--zz', '-K']) }),
    ({ cmd, at, e, opt }) => {
      const [name, ...rest] = cmd.split(' ');
      const args = at === 0 ? [name, opt, ...rest, e] : [name, ...rest, opt, e];
      assert.deepEqual(files.analyze(items(sh('c', args.join(' '))), HOME), []);
    },
    { runs: 100 },
  );
});

test('files: an unknown directory keeps every finding, with a path only for absolute or ~ expressions', async () => {
  await forAll((R) => fileCmd(R), (cmd) => {
    const known = files.analyze(items(sh('c', cmd)), HOME);
    const unknown = files.analyze(items(sh('c', `source x; ${cmd}`)), HOME);
    const key = (f) => JSON.stringify([f.expression, f.operation]);
    assert.deepEqual(unknown.map(key).sort(), known.map(key).sort());
    for (const f of unknown) {
      if (f.path !== null) assert.ok(/^(\/|~)/.test(f.expression), JSON.stringify(f));
      assert.equal(f.dir, null);
    }
  }, { runs: 300 });
});

// ---- task rules (contract "Filters": tasks) ----

test('tasks: each task comes from a task or background shell call whose result reported its id', async () => {
  await forAll(
    (R) => Array.from({ length: R.range(1, 12) }, (_, i) => R.bool(0.2) ? [sh(`c${i}`, 'x'), result(`c${i}`, '', { taskId: R.pick(IDS) })] : taskStep(R, i)).flat(),
    (seq) => {
      const xs = items(...seq);
      const found = tasks.analyze(xs, HOME);
      for (const f of found) {
        const callItem = xs[f.line - 1];
        assert.equal(callItem.kind, 'tool_call');
        const { op } = callItem;
        const want = op.type === 'task' ? { kind: op.kind, label: op.label } : op.type === 'shell' && op.background ? { kind: 'bash', label: op.command } : null;
        assert.ok(want, `task from ${JSON.stringify(op)}`);
        assert.deepEqual({ kind: f.kind, label: f.label }, want);
        assert.equal(f.startedAt, callItem.timestamp);
        assert.equal(f.timestamp, callItem.timestamp);
        assert.ok(xs.some((x) => x.kind === 'tool_result' && x.callId === callItem.callId && x.taskId === f.taskId));
      }
      for (const r of xs.filter((x) => x.kind === 'tool_result' && x.taskId)) {
        const c = xs.find((x) => x.kind === 'tool_call' && x.callId === r.callId);
        if (c && (c.op.type === 'task' || (c.op.type === 'shell' && c.op.background))) assert.ok(found.some((f) => f.taskId === r.taskId), r.taskId);
      }
    },
    { runs: 400 },
  );
});

test('tasks: ended by the first later stop (stopped) or notification with a status (its status)', async () => {
  await forAll(
    (R) => Array.from({ length: R.range(1, 12) }, (_, i) => taskStep(R, i)).flat(),
    (seq) => {
      const xs = items(...seq);
      for (const f of tasks.analyze(xs, HOME)) {
        const startAt = xs.findIndex((x) => x.kind === 'tool_result' && x.taskId === f.taskId
          && xs[f.line - 1].callId === x.callId);
        const endItem = xs.slice(startAt + 1).find((x) => (x.kind === 'tool_call' && x.op.type === 'stop_task' && x.op.taskId === f.taskId)
          || (x.notification?.taskId === f.taskId && x.notification.status));
        if (!endItem) {
          assert.deepEqual([f.endedAt, f.endReason], [null, null]);
        } else {
          assert.equal(f.endedAt, endItem.timestamp);
          assert.equal(f.endReason, endItem.kind === 'tool_call' ? 'stopped' : endItem.notification.status);
        }
      }
    },
    { runs: 400 },
  );
});
