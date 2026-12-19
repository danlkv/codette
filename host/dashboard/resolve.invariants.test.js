// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// resolvePath string rules (doc/dashboard.contract.md "Path resolution") as properties.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePath } from './resolve.js';
import { forAll } from './prop.test.js';

const SEG = ['a', 'b', '.', '..', 'c.d'];
const rel = (R) => R.list((r) => r.pick(SEG), 1, 4).join('/');
const DIRS = ['/r', '/r/a', '/', '~', '~/a', null];
const gen = (R) => ({
  e: R.pick([rel, (r) => '/' + rel(r), (r) => '~/' + rel(r), () => '~', (r) => rel(r) + r.pick(['*', '?', '[0]', '$F', '`x`'])])(R),
  d: R.pick(DIRS),
});
const H = '/h';

test('resolvePath: null or an absolute path without ., .. or empty segments', async () => {
  await forAll(gen, ({ e, d }) => {
    const p = resolvePath(e, d, H);
    if (p === null) return;
    assert.ok(p.startsWith('/'), p);
    if (p !== '/') assert.ok(p.slice(1).split('/').every((s) => s && s !== '.' && s !== '..'), p);
  }, { runs: 500 });
});

test('resolvePath: an expression with * ? [ $ or a backtick gives null', async () => {
  await forAll(gen, ({ e, d }) => {
    if (/[*?[$`]/.test(e)) assert.equal(resolvePath(e, d, H), null);
  }, { runs: 500 });
});

test('resolvePath: absolute and ~ expressions ignore dir; ~ means home', async () => {
  await forAll((R) => ({ x: rel(R), d1: R.pick(DIRS), d2: R.pick(DIRS) }), ({ x, d1, d2 }) => {
    assert.equal(resolvePath('/' + x, d1, H), resolvePath('/' + x, d2, H));
    assert.equal(resolvePath('~/' + x, d1, H), resolvePath(`${H}/${x}`, d2, H));
    assert.equal(resolvePath('~', d1, H), H);
  }, { runs: 300 });
});

test('resolvePath: relative joins dir (with ~ in dir meaning home); null dir gives null', async () => {
  await forAll((R) => ({ x: rel(R), d: R.pick(DIRS) }), ({ x, d }) => {
    const got = resolvePath(x, d, H);
    if (d === null) return assert.equal(got, null);
    const base = d === '~' ? H : d.startsWith('~/') ? H + d.slice(1) : d;
    assert.equal(got, resolvePath(`${base}/${x}`, null, H));
  }, { runs: 300 });
});

test('resolvePath: . is dropped and name/.. cancels', async () => {
  await forAll((R) => ({ a: '/' + rel(R), b: rel(R) }), ({ a, b }) => {
    const want = resolvePath(`${a}/${b}`, null, H);
    assert.equal(resolvePath(`${a}/./${b}`, null, H), want);
    assert.equal(resolvePath(`${a}/z/../${b}`, null, H), want);
  }, { runs: 300 });
});
