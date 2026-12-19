// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formDraft } from '../../cli/form.js';

test('the CLI collects multiple questions into one answer and retries invalid picks', () => {
  const draft = formDraft({
    id: 3,
    message: 'Please answer the following questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: {
          type: 'array',
          items: {
            anyOf: [
              { const: 'A', title: 'Alpha' },
              { const: 'B', title: 'Beta' },
            ],
          },
        },
        question_0_custom: { type: 'string' },
        question_1: { type: 'string', enum: ['yes', 'no'] },
        question_1_custom: { type: 'string' },
      },
    },
  });
  const lines = [];
  draft.show((line) => lines.push(line));
  assert.ok(lines.some((line) => line.includes('/answer 3 1   Alpha')));
  assert.throws(() => draft.answer('2,3'), /Invalid answer/);
  assert.equal(draft.answer('2,1'), undefined);
  const result = draft.answer('other check tomorrow');
  assert.equal(result.action, 'accept');
  assert.deepEqual({ ...result.content }, { question_0: ['B', 'A'], question_1_custom: 'check tomorrow' });
});
