// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// createIndex: scans <projectsDir>/<project>/<id>.jsonl, caches per file by mtime,
// selects full summaries by since/ids (doc/dashboard.contract.md "Index").

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createIndex } from './index.js';
import { user, jsonl } from './helpers.test.js';

const HOUR = 3_600_000;
let root;

async function put(project, id, text, mtimeSec) {
  const p = path.join(root, project, `${id}.jsonl`);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
  if (mtimeSec !== undefined) await fs.utimes(p, mtimeSec, mtimeSec);
  return p;
}

const index = () => createIndex({ projectsDir: root, home: '/h', now: () => 0 });
const ids = (xs) => xs.map((x) => x.id).sort();

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-index-'));
  await put('p', 's1', jsonl(user('a', { t: 10 * HOUR })), 1000);
  await put('p', 's2', jsonl(user('b', { t: 5 * HOUR })), 1000);
  await put('q', 's3', jsonl(user('c', { t: 20 * HOUR, cwd: '/x' })), 1000);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test('activity covers every session with id, title, cwd, lastAt, hours', async () => {
  const res = await index().summaries({ since: Infinity });
  assert.deepEqual(ids(res.activity), ['s1', 's2', 's3']);
  const s3 = res.activity.find((a) => a.id === 's3');
  assert.equal(s3.title, 'c');
  assert.equal(s3.cwd, '/x');
  assert.equal(s3.lastAt, 20 * HOUR);
  assert.deepEqual(s3.hours, [[20 * HOUR, 1]]);
});

test('sessions: lastAt >= since (boundary included)', async () => {
  const res = await index().summaries({ since: 10 * HOUR });
  assert.deepEqual(ids(res.sessions), ['s1', 's3']);
  const s1 = res.sessions.find((s) => s.id === 's1');
  assert.equal(s1.harness, 'claude');
  assert.equal(s1.title, 'a');
});

test('sessions: every id in ids is added regardless of since', async () => {
  const res = await index().summaries({ since: 10 * HOUR, ids: ['s2'] });
  assert.deepEqual(ids(res.sessions), ['s1', 's2', 's3']);
});

test('sessions: since after all sessions gives only requested ids', async () => {
  const idx = index();
  assert.deepEqual((await idx.summaries({ since: 30 * HOUR })).sessions, []);
  assert.deepEqual(ids((await idx.summaries({ since: 30 * HOUR, ids: ['s2'] })).sessions), ['s2']);
});

test('without since, sessions holds only the given ids', async () => {
  const idx = index();
  assert.deepEqual(ids((await idx.summaries({ ids: ['s2'] })).sessions), ['s2']);
  assert.deepEqual((await idx.summaries({})).sessions, []);
  assert.deepEqual(ids((await idx.summaries({})).activity), ['s1', 's2', 's3']);
});

test('non-jsonl files are ignored', async () => {
  await fs.writeFile(path.join(root, 'p', 'x.txt'), 'x');
  const res = await index().summaries({ since: 0 });
  assert.deepEqual(ids(res.activity), ['s1', 's2', 's3']);
});

test('changed and new files are picked up on the next call', async () => {
  const idx = index();
  await idx.summaries({ since: 0 });

  await put('p', 's2', jsonl(user('b', { t: 5 * HOUR }), user('d', { t: 6 * HOUR })), 2000);
  await put('q', 's4', jsonl(user('e', { t: 7 * HOUR })), 2000);

  const res = await idx.summaries({ since: 0 });
  assert.deepEqual(ids(res.activity), ['s1', 's2', 's3', 's4']);
  const s2 = res.sessions.find((s) => s.id === 's2');
  assert.equal(s2.prompts.length, 2);
  assert.equal(res.sessions.find((s) => s.id === 's1').prompts.length, 1);
});

test('a file whose mtime did not change is served from cache', async () => {
  const idx = index();
  const first = await idx.summaries({ since: 0 });
  assert.equal(first.sessions.find((s) => s.id === 's1').title, 'a');

  // Same size, same mtime, different content: must not be re-read.
  await put('p', 's1', jsonl(user('z', { t: 10 * HOUR })), 1000);
  const cached = await idx.summaries({ since: 0 });
  assert.equal(cached.sessions.find((s) => s.id === 's1').title, 'a');

  // New mtime: re-read.
  await fs.utimes(path.join(root, 'p', 's1.jsonl'), 3000, 3000);
  const fresh = await idx.summaries({ since: 0 });
  assert.equal(fresh.sessions.find((s) => s.id === 's1').title, 'z');
});
