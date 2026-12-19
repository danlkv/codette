// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Index invariants I1-I3, M1, M2 and A3 (doc/dashboard.contract.md "Invariants"), plus the
// "Fixes after review" index behavior: async reads one file at a time, shared
// in-flight reads, deleted files leave the cache.
//
// File reads are counted by wrapping node:fs functions and syncing the builtin ESM
// exports, so the index under test needs no hooks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createIndex } from './index.js';
import { summarize } from './summary.js';
import claude from './readers/claude.js';
import { forAll } from './prop.test.js';
import { jsonl, user, assistant, toolUse, toolResult, aiTitle, customTitle } from './helpers.test.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const NOW = 100 * HOUR;

// ---- read counting ----

const reads = { count: new Map(), sync: 0, inFlight: 0, maxInFlight: 0 };
function resetReads() { reads.count = new Map(); reads.sync = 0; reads.inFlight = 0; reads.maxInFlight = 0; }
const isSession = (p) => typeof p === 'string' && p.endsWith('.jsonl') || p instanceof URL && p.pathname.endsWith('.jsonl');
const key = (p) => (p instanceof URL ? p.pathname : p);
function hit(p) { if (isSession(p)) reads.count.set(key(p), (reads.count.get(key(p)) ?? 0) + 1); }
function start(p) { if (isSession(p)) { reads.inFlight++; reads.maxInFlight = Math.max(reads.maxInFlight, reads.inFlight); } }
function end(p) { if (isSession(p)) reads.inFlight--; }
{
  const require = createRequire(import.meta.url);
  const cfs = require('node:fs');
  const cfsp = require('node:fs/promises');
  const { readFile, open } = cfsp;
  cfsp.readFile = async function (p, ...a) {
    hit(p); start(p);
    try { return await readFile.call(this, p, ...a); } finally { end(p); }
  };
  cfsp.open = async function (p, ...a) {
    hit(p); start(p);
    let fh;
    try { fh = await open.call(this, p, ...a); } catch (e) { end(p); throw e; }
    const close = fh.close.bind(fh);
    let closed = false;
    fh.close = async () => { if (!closed) { closed = true; end(p); } return close(); };
    return fh;
  };
  const { readFile: cbRead, createReadStream, readFileSync, openSync } = cfs;
  cfs.readFile = function (p, ...a) {
    hit(p); start(p);
    const cb = a.pop();
    return cbRead.call(this, p, ...a, (...r) => { end(p); cb(...r); });
  };
  cfs.createReadStream = function (p, ...a) {
    hit(p); start(p);
    const s = createReadStream.call(this, p, ...a);
    s.once('close', () => end(p));
    return s;
  };
  cfs.readFileSync = function (p, ...a) { if (isSession(p)) { hit(p); reads.sync++; } return readFileSync.call(this, p, ...a); };
  cfs.openSync = function (p, ...a) { if (isSession(p)) { hit(p); reads.sync++; } return openSync.call(this, p, ...a); };
  syncBuiltinESMExports();
}

// ---- file model ----

const IDS = ['s0', 's1', 's2', 's3', 's4'];
const PROJECT = { s0: 'p', s1: 'p', s2: 'p', s3: 'q', s4: 'q' };

/** Session JSONL: one timestamped prompt first, then a few generated events. */
function sessionText(R) {
  // Some times sit at the 30-min running boundary before NOW.
  const t = () => (R.bool(0.3) ? NOW - R.pick([0, 30 * MIN, 30 * MIN + 1]) : R.int(96) * HOUR + R.int(HOUR));
  const lines = [user(R.pick(['a', 'b', 'c']), { t: t(), cwd: R.pick(['/r', '/x']) })];
  for (let i = R.int(5); i > 0; i--) {
    lines.push(R.pick([
      () => user(R.pick(['a', 'b', '<x>']), { t: t() }),
      () => aiTitle(R.pick(['x', 'y'])),
      () => customTitle(R.pick(['u', 'v'])),
      () => assistant([toolUse('k', 'Bash', { command: 'x', run_in_background: true })], { t: t() }),
      () => toolResult('k', 'x (task a)', { t: t() }),
      () => user('<task-notification><task-id>a</task-id><status>completed</status></task-notification>', { t: t() }),
      () => '{',
    ])());
  }
  return jsonl(...lines);
}

const sessionTextFixed = jsonl(user('a', { t: HOUR }));

const running = (s, now) => (s.lastAt !== null && now - s.lastAt <= 30 * MIN ? s.tasks.filter((t) => t.endedAt === null) : []);

/** Fresh summaries of the model state, selected as the contract says. */
function expected(state, { ids }, now = NOW) {
  const act = [], sessions = [];
  for (const [id, { text }] of state) {
    const s = summarize(claude.read(text), { id, harness: 'claude', home: '/h' });
    act.push({ id, title: s.title, cwd: s.cwd, startedAt: s.startedAt, lastAt: s.lastAt, prompts: s.prompts });
    if (ids.includes(id)) sessions.push({ ...s, running: running(s, now) });
  }
  return sortRes({ activity: act, sessions });
}
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sortRes = (r) => ({ activity: [...r.activity].sort(byId), sessions: [...r.sessions].sort(byId) });

async function tempRoot() { return fsp.mkdtemp(path.join(os.tmpdir(), 'dashboard-inv-')); }
const fileOf = (root, id) => path.join(root, PROJECT[id], `${id}.jsonl`);
async function write(root, id, text, mtimeSec) {
  const p = fileOf(root, id);
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, text);
  await fsp.utimes(p, mtimeSec, mtimeSec);
}
const newIndex = (root, now = () => NOW) => createIndex({ projectsDir: root, home: '/h', now });

const query = (R) => ({ ids: R.list((r) => r.pick([...IDS, 'zz']), 0, 3) });

/** Operation sequence over the session files and index calls. */
function ops(R) {
  return Array.from({ length: R.range(3, 12) }, () => R.pick([
    () => ({ op: 'write', id: R.pick(IDS), text: sessionText(R) }),
    () => ({ op: 'write', id: R.pick(IDS), text: sessionText(R) }),
    () => ({ op: 'delete', id: R.pick(IDS) }),
    () => ({ op: 'other', name: R.pick(['p/x.txt', 'p/x.jsonl.bak', 'q/sub/s9.jsonl', 's9.jsonl']) }),
    () => ({ op: 'call', mode: R.pick(['cold', 'warm', 'concurrent']), q: query(R), q2: query(R) }),
  ])());
}

// ---- I1 ----

test('I1: summaries equal fresh summaries for any file/call sequence (cold, warm, concurrent)', async () => {
  await forAll(ops, async (seq) => {
    const root = await tempRoot();
    try {
      const state = new Map();
      let clock = 1000;
      const warm = newIndex(root);
      for (const s of [...seq, { op: 'call', mode: 'warm', q: { ids: IDS } }]) {
        if (s.op === 'other') {
          const q = path.join(root, s.name);
          await fsp.mkdir(path.dirname(q), { recursive: true });
          await fsp.writeFile(q, sessionTextFixed);
        } else if (s.op === 'write') {
          await write(root, s.id, s.text, ++clock);
          state.set(s.id, { text: s.text });
        } else if (s.op === 'delete') {
          await fsp.rm(fileOf(root, s.id), { force: true });
          state.delete(s.id);
        } else if (s.mode === 'cold') {
          assert.deepEqual(sortRes(await newIndex(root).summaries(s.q)), expected(state, s.q), 'cold');
        } else if (s.mode === 'warm') {
          assert.deepEqual(sortRes(await warm.summaries(s.q)), expected(state, s.q), 'warm');
        } else {
          const [a, b] = await Promise.all([warm.summaries(s.q), warm.summaries(s.q2)]);
          assert.deepEqual(sortRes(a), expected(state, s.q), 'concurrent 1');
          assert.deepEqual(sortRes(b), expected(state, s.q2), 'concurrent 2');
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, { runs: 60 });
});

// ---- I2 ----

const others = (res, bad) => ({
  activity: res.activity.filter((a) => a.id !== bad),
  sessions: res.sessions.filter((s) => s.id !== bad),
});

test('I2: an unreadable or vanished file never changes other sessions results', async () => {
  await forAll(
    (R) => ({
      texts: IDS.map(() => sessionText(R)),
      bad: R.pick(IDS),
      kind: R.pick(['chmod', 'dir', 'dangling', 'vanish-during-call', 'unreadable-after-cache']),
      warmFirst: R.bool(),
    }),
    async ({ texts, bad, kind, warmFirst }) => {
      const root = await tempRoot();
      try {
        const state = new Map();
        for (const [i, id] of IDS.entries()) { await write(root, id, texts[i], 1000 + i); state.set(id, { text: texts[i] }); }
        const idx = newIndex(root);
        if (warmFirst) await idx.summaries({ ids: IDS });
        const p = fileOf(root, bad);
        let pending;
        if (kind === 'chmod' || kind === 'unreadable-after-cache') {
          if (kind === 'chmod') await fsp.utimes(p, 2000, 2000);
          await fsp.chmod(p, 0);
        } else if (kind === 'dir') {
          await fsp.rm(p); await fsp.mkdir(p);
        } else if (kind === 'dangling') {
          await fsp.rm(p); await fsp.symlink(path.join(root, 'nowhere'), p);
        } else {
          pending = idx.summaries({ ids: IDS });
          fs.rmSync(p);
        }
        const res = pending ? await pending : await idx.summaries({ ids: IDS });
        assert.deepEqual(others(sortRes(res), bad), others(expected(state, { ids: IDS }), bad));
      } finally {
        await fsp.chmod(fileOf(root, bad), 0o644).catch(() => {});
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    { runs: 40 },
  );
});

// ---- I3 ----

test('I3: concurrent calls read each changed file once (and unchanged files not at all)', async () => {
  await forAll(
    (R) => ({ texts: IDS.map(() => sessionText(R)), changed: IDS.filter(() => R.bool()), m: R.range(2, 4) }),
    async ({ texts, changed, m }) => {
      const root = await tempRoot();
      try {
        for (const [i, id] of IDS.entries()) await write(root, id, texts[i], 1000 + i);
        const idx = newIndex(root);
        resetReads();
        await Promise.all(Array.from({ length: m }, () => idx.summaries({ ids: IDS })));
        for (const id of IDS) assert.equal(reads.count.get(fileOf(root, id)) ?? 0, 1, `cold ${id}`);
        for (const id of changed) await write(root, id, texts[0], 3000);
        resetReads();
        await Promise.all(Array.from({ length: m }, () => idx.summaries({ ids: IDS })));
        for (const id of IDS) {
          assert.equal(reads.count.get(fileOf(root, id)) ?? 0, changed.includes(id) ? 1 : 0, `warm ${id}`);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    { runs: 30 },
  );
});

// ---- fixes after review ----

test('fix: the index reads session files with async I/O, one at a time, yielding to other work', async () => {
  await forAll(
    (R) => ({ texts: Array.from({ length: R.range(8, 20) }, () => sessionText(R)) }),
    async ({ texts }) => {
      const root = await tempRoot();
      try {
        for (const [i, text] of texts.entries()) {
          const p = path.join(root, 'p', `t${i}.jsonl`);
          await fsp.mkdir(path.dirname(p), { recursive: true });
          await fsp.writeFile(p, text);
        }
        resetReads();
        let ticks = 0, done = false;
        const tick = () => { if (!done) { ticks++; setImmediate(tick); } };
        setImmediate(tick);
        await newIndex(root).summaries({ ids: [] });
        done = true;
        assert.equal(reads.sync, 0, 'synchronous reads');
        assert.equal(reads.maxInFlight, 1, 'reads in flight at once');
        assert.ok(ticks >= texts.length / 2, `only ${ticks} event-loop turns for ${texts.length} files`);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    { runs: 10 },
  );
});

// ---- M1, M2 ----

test('M1: each activity entry has the prompts of its session summary: ascending, no nulls', async () => {
  await forAll(
    (R) => IDS.map(() => sessionText(R)),
    async (texts) => {
      const root = await tempRoot();
      try {
        for (const [i, id] of IDS.entries()) await write(root, id, texts[i], 1000 + i);
        const res = await newIndex(root).summaries({ ids: IDS });
        for (const s of res.sessions) {
          const a = res.activity.find((x) => x.id === s.id);
          assert.deepEqual(a.prompts, s.prompts, s.id);
          assert.ok(!s.prompts.includes(null), s.id);
          assert.deepEqual(s.prompts, [...s.prompts].sort((x, y) => x - y), s.id);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    { runs: 40 },
  );
});

test('M2: running is a subset of open tasks, empty when now - lastAt > 30 min, set per request', async () => {
  await forAll(
    (R) => ({ texts: IDS.map(() => sessionText(R)), nows: R.list((r) => NOW + r.pick([-MIN, 0, 29 * MIN, 30 * MIN, 30 * MIN + 1, 5 * HOUR]), 1, 4) }),
    async ({ texts, nows }) => {
      const root = await tempRoot();
      try {
        for (const [i, id] of IDS.entries()) await write(root, id, texts[i], 1000 + i);
        let cur;
        const idx = newIndex(root, () => cur);
        for (cur of nows) {
          for (const s of (await idx.summaries({ ids: IDS })).sessions) {
            const open = s.tasks.filter((t) => t.endedAt === null).map((t) => JSON.stringify(t));
            for (const t of s.running) assert.ok(open.includes(JSON.stringify(t)), JSON.stringify(t));
            if (s.lastAt === null || cur - s.lastAt > 30 * MIN) assert.deepEqual(s.running, [], s.id);
            else assert.deepEqual(s.running, s.tasks.filter((t) => t.endedAt === null), s.id);
          }
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    { runs: 40 },
  );
});

// ---- A3 ----

test('A3: sessions ids are the requested ids that exist, each once', async () => {
  await forAll(
    (R) => ({ texts: IDS.map(() => sessionText(R)), present: IDS.filter(() => R.bool(0.7)), ids: R.list((r) => r.pick([...IDS, 'zz']), 0, 4) }),
    async ({ texts, present, ids }) => {
      const root = await tempRoot();
      try {
        for (const [i, id] of IDS.entries()) if (present.includes(id)) await write(root, id, texts[i], 1000 + i);
        const { sessions } = await newIndex(root).summaries({ ids });
        const want = [...new Set(ids.filter((id) => present.includes(id)))].sort();
        assert.deepEqual(sessions.map((s) => s.id).sort(), want);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    { runs: 80 },
  );
});
