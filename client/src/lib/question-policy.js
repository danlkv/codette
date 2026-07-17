// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Submit policy for AskUserQuestion blocks, per doc/main.spec.md.

/** Answering `q` submits the whole block immediately: only when it is the
 *  sole question and single-select. */
export function shouldAutoRespond(questions, q) {
  return questions.length === 1 && !q.multiSelect;
}

/** Explicit "Submit answers" affordance: any shape that can't auto-respond. */
export function needsSubmitRow(questions) {
  return questions.length > 1 || (questions.length === 1 && !!questions[0]?.multiSelect);
}

export function allAnswered(questions, answers) {
  return questions.every(q => answers[q.question]);
}
