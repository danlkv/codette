// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Contract tests for silent token refresh, per doc/auth.spec.md
// "Key persistence and token refresh". The peer is a real HTTP server
// speaking the spec'd surface (challenge/verify + a Bearer-guarded route);
// HMAC is verified for real on both sides.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { deriveAuthKey, hmacSign } from './crypto.js';
import { configureAuthRefresh, clearAuthRefresh, refreshToken, authFetch } from './auth-refresh.js';

const USERNAME = 'alice';
const PASSWORD = 'pw';

// ── Fake peer implementing the spec'd auth surface ────────────────────────────
let server, base;
let state; // reset per test

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

async function body(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data ? JSON.parse(data) : {};
}

before(async () => {
  const hostAuthKey = await deriveAuthKey(PASSWORD, USERNAME);
  server = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/auth/challenge') {
      state.challengeCalls++;
      if (state.hostDown) return json(res, 503, { error: 'Host not connected' });
      const nonce = 'nonce-' + state.challengeCalls;
      state.nonces.add(nonce);
      return json(res, 200, { nonce });
    }
    if (req.method === 'POST' && req.url === '/api/auth/verify') {
      state.verifyCalls++;
      const { username, nonce, response } = await body(req);
      const expected = await hmacSign(hostAuthKey, nonce);
      if (username !== USERNAME || !state.nonces.delete(nonce) || response !== expected) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      const token = 'tok-' + state.verifyCalls;
      state.validTokens.add(token);
      return json(res, 200, { token });
    }
    if (req.url === '/protected') {
      const tok = (req.headers.authorization || '').slice(7);
      if (!state.validTokens.has(tok)) return json(res, 401, { error: 'Unauthorized' });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  state = { challengeCalls: 0, verifyCalls: 0, nonces: new Set(), validTokens: new Set(), tokens: [], failures: 0 };
  clearAuthRefresh();
});

async function configure({ password = PASSWORD, authKey } = {}) {
  const key = authKey !== undefined ? authKey : await deriveAuthKey(password, USERNAME);
  configureAuthRefresh({
    base,
    username: USERNAME,
    getAuthKey: async () => key,
    onToken: t => state.tokens.push(t),
    onAuthFailure: () => state.failures++,
  });
}

// ── refreshToken ──────────────────────────────────────────────────────────────

test('refreshToken mints a new token via challenge/verify', async () => {
  await configure();
  const token = await refreshToken();
  assert.equal(token, 'tok-1');
  assert.deepEqual(state.tokens, ['tok-1']);
  assert.ok(state.validTokens.has(token));
});

test('refreshToken with wrong password rejects and reports auth failure', async () => {
  await configure({ password: 'wrong' });
  await assert.rejects(refreshToken());
  assert.equal(state.failures, 1);
  assert.deepEqual(state.tokens, []);
});

test('refreshToken without stored authKey rejects and reports auth failure', async () => {
  await configure({ authKey: null });
  await assert.rejects(refreshToken());
  assert.equal(state.failures, 1);
  assert.equal(state.challengeCalls, 0);
});

test('concurrent refreshToken calls share one challenge/verify', async () => {
  await configure();
  const [a, b] = await Promise.all([refreshToken(), refreshToken()]);
  assert.equal(a, b);
  assert.equal(state.verifyCalls, 1);
});

// ── Transient vs credential failures ─────────────────────────────────────────
// Per doc/auth.spec.md: transient failure (host not connected, network error)
// is retried, never logged out — onAuthFailure fires only for credential
// failures.

test('refreshToken on challenge 503 rejects without auth failure', async () => {
  await configure();
  state.hostDown = true;
  await assert.rejects(refreshToken());
  assert.equal(state.failures, 0);
});

test('refreshToken on network error rejects without auth failure', async () => {
  await configure();
  configureAuthRefresh({
    base: 'http://127.0.0.1:1', // nothing listening
    username: USERNAME,
    getAuthKey: async () => await deriveAuthKey(PASSWORD, USERNAME),
    onToken: t => state.tokens.push(t),
    onAuthFailure: () => state.failures++,
  });
  await assert.rejects(refreshToken());
  assert.equal(state.failures, 0);
});

test('authFetch with host down returns the 401 without auth failure', async () => {
  await configure();
  state.hostDown = true;
  const res = await authFetch(`${base}/protected`, {}, 'stale');
  assert.equal(res.status, 401);
  assert.equal(state.failures, 0);
});

// ── authFetch ─────────────────────────────────────────────────────────────────

test('authFetch passes through when token is valid', async () => {
  await configure();
  state.validTokens.add('good');
  const res = await authFetch(`${base}/protected`, {}, 'good');
  assert.equal(res.status, 200);
  assert.equal(state.verifyCalls, 0);
});

test('authFetch on 401 refreshes and retries once, succeeding', async () => {
  await configure();
  const res = await authFetch(`${base}/protected`, {}, 'stale');
  assert.equal(res.status, 200);
  assert.equal(state.verifyCalls, 1);
  assert.deepEqual(state.tokens, ['tok-1']);
});

test('authFetch reports auth failure when refresh fails, returns the 401', async () => {
  await configure({ password: 'wrong' });
  const res = await authFetch(`${base}/protected`, {}, 'stale');
  assert.equal(res.status, 401);
  assert.equal(state.failures, 1);
});

test('concurrent authFetch 401s share one refresh', async () => {
  await configure();
  const [r1, r2] = await Promise.all([
    authFetch(`${base}/protected`, {}, 'stale'),
    authFetch(`${base}/protected`, {}, 'stale'),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(state.verifyCalls, 1);
});
