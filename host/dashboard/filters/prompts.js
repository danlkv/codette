// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// Prompts typed by a person: user messages that are neither harness-injected nor from a subagent.

function analyze(items) {
  return items
    .filter(it => it.kind === 'message' && it.role === 'user' && !it.meta && !it.sidechain)
    .map(it => ({ line: it.source.line, timestamp: it.timestamp }));
}

export default { name: 'prompts', analyze };
