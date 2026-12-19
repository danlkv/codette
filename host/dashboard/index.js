// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Dashboard index ──────────────────────────────────────────────────────────
// Summaries of all Claude sessions under `projectsDir`
// (`<projectsDir>/<project>/<id>.jsonl`), cached per file by mtime and size.
// Files are read with async I/O one at a time.

import { readdir, readFile, stat } from 'fs/promises';
import { basename, join } from 'path';
import { readers } from './readers/index.js';
import { summarize } from './summary.js';

const RUNNING_WINDOW = 30 * 60_000;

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
  const cache = new Map();     // path → { version, summary }
  const inflight = new Map();  // path → { version, promise }; shared by concurrent calls
  const reader = readers.claude;

  async function parse(path, version) {
    const items = reader.read(await readFile(path, 'utf8'));
    const id = basename(path, '.jsonl');
    const entry = { version, summary: summarize(items, { id, harness: reader.harness, home }) };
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

  async function summaries({ ids = [] } = {}) {
    const paths = await sessionFiles(projectsDir);
    const all = [];
    for (const path of paths) {
      try { all.push((await load(path)).summary); } catch { cache.delete(path); }  // vanished or unreadable
    }
    const present = new Set(paths);
    for (const path of cache.keys()) if (!present.has(path)) cache.delete(path);
    // Unfinished tasks count as running only while the session was active recently.
    const t = now();
    const recent = s => s.lastAt != null && t - s.lastAt <= RUNNING_WINDOW;
    const wanted = new Set(ids), sessions = [];
    for (const s of all) {
      if (!wanted.delete(s.id)) continue;  // each requested id once
      sessions.push({ ...s, running: recent(s) ? s.tasks.filter(t => t.endedAt === null) : [] });
    }
    return {
      activity: all.map(({ id, title, cwd, startedAt, lastAt, prompts }) => ({ id, title, cwd, startedAt, lastAt, prompts })),
      sessions,
    };
  }

  return { summaries };
}
