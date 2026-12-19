// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Session summary ──────────────────────────────────────────────────────────
// Combines filter findings of one transcript into a SessionSummary.

import { posix } from 'path';
import { filters } from './filters/index.js';
import prompts from './filters/prompts.js';

const HOUR = 3600_000;
const RUNNING_WINDOW = 30 * 60_000;

// Unfinished tasks count as running only while the session was active recently.
export function runningTasks(tasks, lastAt, now) {
  return lastAt != null && now - lastAt <= RUNNING_WINDOW ? tasks.filter(t => t.endedAt === null) : [];
}

export function activity(items) {
  const counts = new Map();
  for (const { timestamp: t } of prompts.analyze(items, {})) {
    if (t == null) continue;
    const hour = Math.floor(t / HOUR) * HOUR;
    counts.set(hour, (counts.get(hour) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => a[0] - b[0]);
}

// Directories written to, latest first; unresolved targets (dir null) last.
function writtenDirs(files) {
  const lastAt = new Map();
  for (const f of files) {
    if (f.operation === 'read' || f.operation === 'unknown') continue;
    const dir = f.path === null ? null : posix.dirname(f.path);
    const prev = lastAt.get(dir);
    lastAt.set(dir, prev == null || (f.timestamp != null && f.timestamp > prev) ? f.timestamp : prev);
  }
  const rank = ({ dir, lastAt }) => (dir === null ? -Infinity : lastAt ?? -Number.MAX_VALUE);
  return [...lastAt].map(([dir, lastAt]) => ({ dir, lastAt })).sort((a, b) => rank(b) - rank(a));
}

export function summarize(items, { id, harness, home, now }) {
  const found = Object.fromEntries(filters.map(f => [f.name, f.analyze(items, { home })]));
  const times = items.map(it => it.timestamp).filter(t => t != null);
  const lastAt = times.at(-1) ?? null;
  const lastText = type => items.findLast(it => it.kind === 'other' && it.type === type)?.text;
  const named = lastText('custom-title') ?? lastText('ai-title');
  const firstLine = found.prompts[0]?.line;
  const firstPrompt = items.find(it => it.kind === 'message' && !it.meta && it.source.line === firstLine);
  return {
    id, harness,
    cwd: items.find(it => it.cwd != null)?.cwd ?? null,
    title: named ?? firstPrompt?.text.slice(0, 80) ?? '',
    startedAt: times[0] ?? null,
    lastAt,
    prompts: found.prompts.map(p => p.timestamp).filter(t => t != null),  // as counted by activity()
    files: found.files,
    pushes: found.pushes,
    tasks: found.tasks,
    dirs: writtenDirs(found.files),
    running: runningTasks(found.tasks, lastAt, now),
  };
}
