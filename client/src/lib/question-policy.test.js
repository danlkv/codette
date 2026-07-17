// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Submit policy for AskUserQuestion blocks, per doc/main.spec.md:
// auto-respond only for a single single-select question; every other shape
// needs an explicit "Submit answers" affordance.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldAutoRespond, needsSubmitRow, allAnswered } from './question-policy.js';

const q1 = { question: 'a' };
const q1m = { question: 'a', multiSelect: true };
const q2 = { question: 'b' };

test('single single-select question auto-responds', () => {
  assert.equal(shouldAutoRespond([q1], q1), true);
});

test('single multiSelect question does not auto-respond', () => {
  assert.equal(shouldAutoRespond([q1m], q1m), false);
});

test('multi-question block never auto-responds', () => {
  assert.equal(shouldAutoRespond([q1, q2], q1), false);
});

test('submit row hidden for single single-select question', () => {
  assert.equal(needsSubmitRow([q1]), false);
});

test('submit row shown for single multiSelect question', () => {
  assert.equal(needsSubmitRow([q1m]), true);
});

test('submit row shown for multi-question block', () => {
  assert.equal(needsSubmitRow([q1, q2]), true);
});

test('allAnswered true when every question has an answer', () => {
  assert.equal(allAnswered([q1, q2], { a: 'x', b: 'y' }), true);
});

test('allAnswered false when any question lacks an answer', () => {
  assert.equal(allAnswered([q1, q2], { a: 'x' }), false);
});
