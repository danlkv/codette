// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Dashboard API invariants A1-A2 (doc/dashboard.contract.md "Invariants") and the
// since/until query fix ("Fixes after review").
//
// Boots the real server (child process) with a pre-seeded username binding, connects a
// fake host over /host that answers RPCs with host/rpc.js RpcServer, and calls the
// dashboard routes over HTTP. Request counts stay under the server's "expensive" rate
// limit (60 per minute per IP).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { SignJWT, importPKCS8, calculateJwkThumbprint, exportJWK } from 'jose';
import { WebSocket } from 'ws';
import { RpcServer } from '../../host/rpc.js';
import { deriveKey, encrypt, decrypt } from '../../shared/crypto.js';
import { forAll } from '../../host/dashboard/prop.test.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = await new Promise((resolve) => {
  const s = createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const BASE = `http://localhost:${PORT}`;
const USERNAME = 'u';
const ROUTES = ['/api/session_summaries', '/api/harness_status'];
const RPC_OF = { '/api/session_summaries': 'get_session_summaries', '/api/harness_status': 'get_harness_status' };
const MIN_IAT = 1000; // seconds; chat JWTs with iat below this are revoked

let dataDir, serverProc, hostWs, host, other, e2eKey;
const received = [];                 // RPC requests seen by the fake host
let answer = { x: 1 };               // value the fake host handlers return
const rpc = new RpcServer();
for (const t of Object.values(RPC_OF)) rpc.register(t, () => answer);

async function newKey() {
  const { privateKey: pem, publicKey: spki } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const key = await importPKCS8(pem, 'ES256', { extractable: true });
  const { d: _d, ...jwk } = await exportJWK(key);
  return { key, spki, jwk, jkt: await calculateJwkThumbprint(jwk, 'sha256') };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chatJwt({ signer = host, username = USERNAME, aud = 'codette-chat', iss = `host:${host.jkt}`,
  iat = Math.floor(Date.now() / 1000), exp = '60s' } = {}) {
  let j = new SignJWT({ username }).setProtectedHeader({ alg: 'ES256' }).setAudience(aud).setIssuer(iss).setIssuedAt(iat);
  if (exp !== null) j = j.setExpirationTime(exp);
  return j.sign(signer.key);
}

before(async () => {
  host = await newKey();
  other = await newKey();
  e2eKey = await deriveKey('p', USERNAME);
  dataDir = mkdtempSync(join(tmpdir(), 'codette-dash-routes-'));
  writeFileSync(join(dataDir, 'username-owners.json'), JSON.stringify({
    byName: { [USERNAME]: { fp: host.jkt, claimedAt: Date.now(), idp: 'test', idp_sub: 't' } },
    byPubkey: { [host.jkt]: { username: USERNAME, jwk: host.jwk } },
  }));
  const providersFile = join(dataDir, 'oidc-providers.jsonc');
  writeFileSync(providersFile, '{ "providers": [ { "kind": "trial", "label": "t" } ] }\n');
  serverProc = spawn(process.execPath, [join(__dirname, 'index.js')], {
    env: { ...process.env, PORT: String(PORT), CODETTE_DATA_DIR: dataDir, CODETTE_OIDC_PROVIDERS_FILE: providersFile },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start in 10s')), 10_000);
    serverProc.stdout.on('data', (d) => { if (d.toString().includes('listening on port')) { clearTimeout(timer); resolve(); } });
    serverProc.once('exit', (c) => reject(new Error(`server exited early (${c})`)));
  });

  const proof = await new SignJWT({}).setProtectedHeader({ alg: 'ES256' }).setIssuer(host.jkt)
    .setAudience(`${BASE}/host`).setIssuedAt().setExpirationTime('60s')
    .setJti(randomBytes(16).toString('hex')).sign(host.key);
  hostWs = new WebSocket(`ws://localhost:${PORT}/host?proof=${encodeURIComponent(proof)}&clientUsername=${USERNAME}`);
  await new Promise((resolve, reject) => { hostWs.once('open', resolve); hostWs.once('error', reject); });
  hostWs.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.id && Object.values(RPC_OF).includes(msg.type)) received.push(msg);
    rpc.handle(hostWs, msg);
  });
  hostWs.send(JSON.stringify({ type: 'host_pubkey', pubkey: host.spki, min_iat: MIN_IAT }));
  await sleep(300);
});

after(() => {
  hostWs?.close();
  serverProc?.kill('SIGKILL');
  rmSync(dataDir, { recursive: true, force: true });
});

async function get(route, query, authorization) {
  const res = await fetch(`${BASE}${route}${query}`, { headers: authorization ? { authorization } : {} });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ---- A1 ----

/** Authorization header values that are not a valid chat JWT for this host. */
const BAD_AUTH = {
  none: async () => null,
  basic: async () => 'Basic x',
  emptyBearer: async () => 'Bearer ',
  garbage: async () => 'Bearer x.y.z',
  otherKey: async () => `Bearer ${await chatJwt({ signer: other })}`,
  wrongAud: async () => `Bearer ${await chatJwt({ aud: 'x' })}`,
  wrongIss: async () => `Bearer ${await chatJwt({ iss: 'host:x' })}`,
  expired: async () => `Bearer ${await chatJwt({ iat: Math.floor(Date.now() / 1000) - 120, exp: Math.floor(Date.now() / 1000) - 60 })}`,
  noExp: async () => `Bearer ${await chatJwt({ exp: null })}`,
  revoked: async () => `Bearer ${await chatJwt({ iat: MIN_IAT - 1, exp: '60s' })}`,
  tampered: async () => {
    const [h, , s] = (await chatJwt()).split('.');
    const p = Buffer.from(JSON.stringify({ username: USERNAME, aud: 'codette-chat', iss: `host:${host.jkt}`, iat: 1, exp: 9e9 })).toString('base64url');
    return `Bearer ${h}.${p}.${s}`;
  },
  algNone: async () => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `Bearer ${enc({ alg: 'none' })}.${enc({ username: USERNAME, aud: 'codette-chat', iss: `host:${host.jkt}`, iat: Math.floor(Date.now() / 1000), exp: 9e9 })}.`;
  },
  unknownUser: async () => `Bearer ${await chatJwt({ signer: other, username: 'v' })}`,
};
const QUERIES = ['', '?since=0', '?since=1&until=2&ids=a,b', '?ids=a'];

test('A1: no valid JWT -> no RPC and 401 (503 when the claimed user has no connected host)', async () => {
  const kinds = Object.keys(BAD_AUTH);
  let i = 0;
  await forAll(
    (R) => ({ route: R.pick(ROUTES), kind: kinds[i++ % kinds.length], q: R.pick(QUERIES) }),
    async ({ route, kind, q }) => {
      received.length = 0;
      const { status } = await get(route, q, await BAD_AUTH[kind]());
      await sleep(30);
      assert.equal(status, kind === 'unknownUser' ? 503 : 401, kind);
      assert.deepEqual(received.map((m) => m.type), [], 'RPC sent');
    },
    { runs: 26 },
  );
});

// ---- A2 ----

function json(R, depth = 2) {
  const k = R.int(depth > 0 ? 7 : 5);
  if (k === 0) return null;
  if (k === 1) return R.bool();
  if (k === 2) return R.range(-1000, 1000) / R.pick([1, 4]);
  if (k === 3) return R.str(['a', ' ', '"', '\\', 'é', '😀', '<', '\n'], 6);
  if (k === 4) return R.str(['b', 'c'], 3);
  if (k === 5) return R.list((r) => json(r, depth - 1), 0, 3);
  return Object.fromEntries(R.list((r) => [r.str(['k', 'x', '_'], 3, 1), json(r, depth - 1)], 0, 3));
}

test('A2: with e2e on, decrypting the relayed response gives exactly the host handler result', async () => {
  rpc.encryptResult = async (result) => encrypt(e2eKey, JSON.stringify(result));
  try {
    const auth = `Bearer ${await chatJwt()}`;
    await forAll(
      (R) => ({ route: R.pick(ROUTES), value: { v: json(R, 3), activity: R.list((r) => json(r, 1), 0, 2) } }),
      async ({ route, value }) => {
        answer = value;
        const { status, body } = await get(route, '?since=0', auth);
        assert.equal(status, 200);
        assert.ok(body?.nonce && body?.ciphertext, `not encrypted: ${JSON.stringify(body)}`);
        assert.deepEqual(JSON.parse(await decrypt(e2eKey, body.nonce, body.ciphertext)), value);
      },
      { runs: 10 },
    );
  } finally {
    rpc.encryptResult = null;
    answer = { x: 1 };
  }
});

// ---- fix: since / until parsing ----

const VALUES = [undefined, '', ' ', '\t', 'abc', '0', '5', '-3', '1e3', '1.5', 'NaN', 'Infinity'];
const parsed = (v) => (v === undefined || v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));

test('fix: the route forwards since/until, treating empty, blank or non-numeric values as missing', async () => {
  const auth = `Bearer ${await chatJwt()}`;
  await forAll(
    (R) => ({ since: R.pick(VALUES), until: R.pick(VALUES) }),
    async ({ since, until }) => {
      const qs = new URLSearchParams();
      if (since !== undefined) qs.set('since', since);
      if (until !== undefined) qs.set('until', until);
      received.length = 0;
      const { status } = await get('/api/session_summaries', `?${qs}`, auth);
      assert.equal(status, 200);
      assert.equal(received.length, 1);
      assert.equal(received[0].since ?? null, parsed(since), 'since');
      assert.equal(received[0].until ?? null, parsed(until), 'until');
    },
    { runs: 14 },
  );
});
