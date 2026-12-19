// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Claude reader invariants R1-R3 (doc/dashboard.contract.md "Invariants") and the
// "[Request interrupted" fix, on generated inputs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import claude from './claude.js';
import { forAll } from '../prop.test.js';
import {
  user, assistant, toolResult, aiTitle, customTitle, queueOp, text, thinking, toolUse,
} from '../helpers.test.js';

const JUNK = ['{', '}', '[', ']', '"', ':', ',', 'a', ' ', '\\', 'null', '0', '\u0000', 'é', '😀', '<', 'x'];
const WORDS = ['a', '<x>', '<task-notification>', '[Request interrupted', ' ', '', 'x y'];
const TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Agent', 'Task', 'Monitor', 'TaskStop', 'Z'];
const TYPES = ['user', 'assistant', 'queue-operation', 'attachment', 'ai-title', 'custom-title',
  'last-prompt', 'progress', 'system', 'zz'];

/** Arbitrary JSON value of small depth. */
function anyValue(R, depth = 2) {
  const k = R.int(depth > 0 ? 7 : 5);
  if (k === 0) return null;
  if (k === 1) return R.bool();
  if (k === 2) return R.range(-5, 5);
  if (k === 3) return R.str(JUNK, 4);
  if (k === 4) return R.pick(WORDS);
  if (k === 5) return R.list((r) => anyValue(r, depth - 1), 0, 3);
  return Object.fromEntries(R.list((r) => [r.pick(['type', 'content', 'text', 'id', 'name', 'input', 'message']),
    anyValue(r, depth - 1)], 0, 3));
}

/** Event-shaped JSON with possibly wrong field types. */
function oddEvent(R) {
  const ev = { type: R.pick(TYPES) };
  if (R.bool()) ev.message = R.bool(0.7)
    ? { role: R.pick(['user', 'assistant', 5]), content: R.bool() ? R.pick(WORDS) : R.list(oddBlock, 0, 3) }
    : anyValue(R);
  if (R.bool()) ev.timestamp = R.pick([new Date(R.int(1e12)).toISOString(), 'x', 5, null]);
  if (R.bool()) ev.cwd = R.pick(['/r', null, 5]);
  if (R.bool()) ev.isMeta = anyValue(R, 0);
  if (R.bool()) ev.isSidechain = anyValue(R, 0);
  if (R.bool()) ev.toolUseResult = anyValue(R);
  if (R.bool()) ev.operation = R.pick(['enqueue', 'remove', 5]);
  if (R.bool()) ev.content = anyValue(R, 0);
  return JSON.stringify(ev);
}
function oddBlock(R) {
  const b = { type: R.pick(['text', 'thinking', 'tool_use', 'tool_result', 'image', 5]) };
  for (const k of ['text', 'thinking', 'id', 'name', 'input', 'tool_use_id', 'content', 'is_error']) {
    if (R.bool(0.4)) b[k] = k === 'name' && R.bool() ? R.pick(TOOLS) : anyValue(R, 1);
  }
  return b;
}

/** user / assistant event whose blocks have arbitrary field types. */
const messageEvent = (R) => JSON.stringify({
  type: R.pick(['user', 'assistant']),
  message: { role: R.pick(['user', 'assistant']), content: R.list(oddBlock, 1, 3) },
});

/** Well-formed event line built from the JSONL helpers. */
function goodLine(R) {
  const o = { t: R.int(1e12), sidechain: R.bool(0.2), ...(R.bool(0.2) ? { isMeta: true } : {}) };
  const w = () => R.pick(WORDS) + R.str(['a', 'b'], 2);
  switch (R.int(9)) {
    case 0: return user(w(), o);
    case 1: return user([text(w())], o);
    case 2: return assistant(R.list((r) => r.pick([text(w()), thinking(w()), toolUse('c', r.pick(TOOLS), { command: 'x' })]), 1, 3), o);
    case 3: return toolResult('c', w(), { ...o, toolUseResult: R.bool() ? { status: 'completed' } : undefined });
    case 4: return aiTitle(w());
    case 5: return customTitle(w());
    case 6: return queueOp(R.pick(['enqueue', 'remove']), w());
    case 7: return user(`<task-notification><task-id>${w()}</task-id></task-notification>`, o);
    default: return oddEvent(R);
  }
}

const line = (R) => R.pick([goodLine, goodLine, oddEvent, (r) => r.str(JUNK, 6), () => ''])(R) + (R.bool(0.15) ? '\r' : '');
/** Multi-line text; some lines end with \r. */
const textGen = (R) => R.list(line, 0, 6).join('\n');

test('R1: read never throws, for any string', async () => {
  await forAll(
    (R) => R.pick([textGen, textGen, (r) => r.list(messageEvent, 1, 4).join('\n'), (r) => r.str([...JUNK, '\n', '\r'], 40), (r) => r.list(oddEvent, 1, 4).join(r.pick(['\n', '\r\n']))])(R),
    (s) => { assert.ok(Array.isArray(claude.read(s))); },
    { runs: 1000 },
  );
});

test('R2: line locality: read(a + "\\n" + b) = read(a) ++ shifted read(b)', async () => {
  await forAll(
    (R) => ({ a: textGen(R), b: textGen(R) }),
    ({ a, b }) => {
      const k = a.split('\n').length;
      const shifted = claude.read(b).map((it) => ({ ...it, source: { ...it.source, line: it.source.line + k } }));
      assert.deepEqual(claude.read(a + '\n' + b), [...claude.read(a), ...shifted]);
    },
    { runs: 300 },
  );
});

test('R3: every item source.raw is exactly line source.line of the input', async () => {
  await forAll(textGen, (s) => {
    const lines = s.split('\n');
    for (const it of claude.read(s)) assert.equal(it.source.raw, lines[it.source.line - 1]);
  }, { runs: 300 });
});

test('fix: a user message whose text starts with [Request interrupted is meta', async () => {
  await forAll(
    (R) => ({ suffix: R.str(['a', ' ', ']', '<', 'x', 'é'], 8), block: R.bool() }),
    ({ suffix, block }) => {
      const t = '[Request interrupted' + suffix;
      const [it] = claude.read(user(block ? [text(t)] : t));
      assert.equal(it.kind, 'message');
      assert.equal(it.meta, true);
    },
  );
});

test('fix: a content block whose text is not a string is read as empty text', async () => {
  await forAll(
    (R) => ({ v: R.pick([5, null, true, [], ['a'], { a: 1 }]), assistantSide: R.bool() }),
    ({ v, assistantSide }) => {
      const block = { type: 'text', text: v };
      const [it] = claude.read(assistantSide ? assistant([block]) : user([block]));
      assert.equal(it.kind, 'message');
      assert.equal(it.text, '');
    },
    { runs: 30 },
  );
});
