// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Session summary ──────────────────────────────────────────────────────────
// Combines filter findings of one transcript into a SessionSummary.

import { filters } from './filters/index.js';

export function summarize(items, { id, harness, home }) {
  const found = Object.fromEntries(filters.map(f => [f.name, f.analyze(items, { home })]));
  const times = items.map(it => it.timestamp).filter(t => t != null);
  const lastText = type => items.findLast(it => it.kind === 'other' && it.type === type)?.text;
  const named = lastText('custom-title') ?? lastText('ai-title');
  const firstLine = found.prompts[0]?.line;
  const firstPrompt = items.find(it => it.kind === 'message' && !it.meta && it.source.line === firstLine);
  return {
    id, harness,
    cwd: items.find(it => it.cwd != null)?.cwd ?? null,
    title: named ?? firstPrompt?.text.slice(0, 80) ?? '',
    startedAt: times[0] ?? null,
    lastAt: times.at(-1) ?? null,
    prompts: found.prompts.map(p => p.timestamp).filter(t => t != null).sort((a, b) => a - b),
    files: found.files,
    pushes: found.pushes,
    tasks: found.tasks,
  };
}
