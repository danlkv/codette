// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Dashboard index ──────────────────────────────────────────────────────────
// Summaries of all Claude sessions under `projectsDir`
// (`<projectsDir>/<project>/<id>.jsonl`), cached per file by mtime.

import { readdir, readFile, stat } from 'fs/promises';
import { basename, join } from 'path';
import { readers } from './readers/index.js';
import { summarize, activity, runningTasks } from './summary.js';

async function sessionFiles(projectsDir) {
  const projects = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const lists = await Promise.all(projects.filter(p => p.isDirectory()).map(async p => {
    const dir = join(projectsDir, p.name);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return entries.filter(e => e.isFile() && e.name.endsWith('.jsonl')).map(e => join(dir, e.name));
  }));
  return lists.flat();
}

export function createIndex({ projectsDir, home, now = Date.now }) {
  const cache = new Map();  // path → { mtimeMs, summary, hours }
  const reader = readers.claude;

  async function load(path) {
    const { mtimeMs } = await stat(path);
    const hit = cache.get(path);
    if (hit?.mtimeMs === mtimeMs) return hit;
    const items = reader.read(await readFile(path, 'utf8'));
    const id = basename(path, '.jsonl');
    const entry = { mtimeMs, summary: summarize(items, { id, harness: reader.harness, home, now: now() }), hours: activity(items) };
    cache.set(path, entry);
    return entry;
  }

  async function summaries({ since, ids = [] } = {}) {
    const paths = await sessionFiles(projectsDir);
    const entries = (await Promise.all(paths.map(p => load(p).catch(() => null)))).filter(Boolean);
    const present = new Set(paths);
    for (const path of cache.keys()) if (!present.has(path)) cache.delete(path);
    const t = now();
    const all = entries.map(e => ({ ...e.summary, running: runningTasks(e.summary.tasks, e.summary.lastAt, t) }));
    return {
      activity: all.map((s, i) => ({ id: s.id, title: s.title, cwd: s.cwd, lastAt: s.lastAt, hours: entries[i].hours })),
      sessions: all.filter(s => (since != null && s.lastAt != null && s.lastAt >= since) || ids.includes(s.id)),
    };
  }

  return { summaries };
}
