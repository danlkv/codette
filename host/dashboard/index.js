// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Dashboard index ──────────────────────────────────────────────────────────
// Summaries of all Claude sessions under `projectsDir`
// (`<projectsDir>/<project>/<id>.jsonl`), cached per file by mtime and size.
// Files are read with async I/O one at a time.

import { readdir, readFile, stat } from 'fs/promises';
import { basename, join } from 'path';
import { readers } from './readers/index.js';
import { summarize, activity, runningTasks } from './summary.js';

// One directory at a time, so a large tree never blocks other host work for long.
async function sessionFiles(projectsDir) {
  const files = [];
  const projects = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = join(projectsDir, p.name);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) if (e.isFile() && e.name.endsWith('.jsonl')) files.push(join(dir, e.name));
  }
  return files;
}

export function createIndex({ projectsDir, home, now = Date.now }) {
  const cache = new Map();     // path → { version, summary, hours }
  const inflight = new Map();  // path → { version, promise }; shared by concurrent calls
  const reader = readers.claude;

  async function parse(path, version) {
    const items = reader.read(await readFile(path, 'utf8'));
    const id = basename(path, '.jsonl');
    const entry = { version, summary: summarize(items, { id, harness: reader.harness, home, now: now() }), hours: activity(items) };
    if (inflight.get(path)?.version === version) cache.set(path, entry);  // a newer read may have started
    return entry;
  }

  async function load(path) {
    const { mtimeMs, size } = await stat(path);
    const version = `${mtimeMs}:${size}`;
    const hit = cache.get(path);
    if (hit?.version === version) return hit;
    const pending = inflight.get(path);
    if (pending?.version === version) return pending.promise;
    const promise = parse(path, version).finally(() => {
      if (inflight.get(path)?.promise === promise) inflight.delete(path);
    });
    inflight.set(path, { version, promise });
    return promise;
  }

  // Active in [since, until): lastAt >= since and startedAt < until. No `since` → ids only.
  const active = (s, since, until) =>
    since != null && s.lastAt != null && s.lastAt >= since && (until == null || s.startedAt < until);

  async function summaries({ since, until, ids = [] } = {}) {
    const paths = await sessionFiles(projectsDir);
    const entries = [];
    for (const path of paths) {
      try { entries.push(await load(path)); } catch { cache.delete(path); }  // vanished or unreadable
    }
    const present = new Set(paths);
    for (const path of cache.keys()) if (!present.has(path)) cache.delete(path);
    const t = now();
    const all = entries.map(e => ({ ...e.summary, running: runningTasks(e.summary.tasks, e.summary.lastAt, t) }));
    return {
      activity: all.map((s, i) => ({ id: s.id, title: s.title, cwd: s.cwd, lastAt: s.lastAt, hours: entries[i].hours })),
      sessions: all.filter(s => active(s, since, until) || ids.includes(s.id)),
    };
  }

  return { summaries };
}
