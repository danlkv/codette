// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Silent token refresh, per doc/auth.spec.md "Key persistence and token
// refresh": on auth rejection re-run challenge/verify with the stored
// authKey — single-flight, no user interaction. Credential failure (missing
// key, rejected verify) surfaces via onAuthFailure (login screen); transient
// failure (host not connected, network error) rejects without it so callers
// retry instead of logging out.

import { hmacSign } from './crypto.js';

let _cfg = null;      // { base, username, getAuthKey, onToken, onAuthFailure }
let _inflight = null; // shared refresh promise (single-flight)

export function configureAuthRefresh(cfg) {
  _cfg = { base: '', ...cfg };
  _inflight = null;
}

export function clearAuthRefresh() {
  _cfg = null;
  _inflight = null;
}

/** Mint a new JWT via challenge/verify with the stored authKey.
 *  Single-flight: concurrent calls share one exchange.
 *  On failure: notifies onAuthFailure and rejects. */
export function refreshToken() {
  if (!_cfg) return Promise.reject(new Error('auth refresh not configured'));
  if (!_inflight) {
    _inflight = doRefresh(_cfg)
      .catch(e => { if (e.credential) _cfg?.onAuthFailure?.(); throw e; })
      .finally(() => { _inflight = null; });
  }
  return _inflight;
}

function credentialError(msg) {
  const e = new Error(msg);
  e.credential = true;
  return e;
}

async function doRefresh(cfg) {
  const authKey = await cfg.getAuthKey();
  if (!authKey) throw credentialError('no stored authKey');
  const chalRes = await fetch(`${cfg.base}/api/auth/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cfg.username }),
  });
  // Challenge is pre-credential: any failure here (503 host not connected,
  // rate limit, ...) is transient.
  if (!chalRes.ok) throw new Error(`challenge failed: HTTP ${chalRes.status}`);
  const { nonce } = await chalRes.json();
  const response = await hmacSign(authKey, nonce);
  const verRes = await fetch(`${cfg.base}/api/auth/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cfg.username, nonce, response }),
  });
  if (verRes.status === 401) throw credentialError('verify rejected');
  if (!verRes.ok) throw new Error(`verify failed: HTTP ${verRes.status}`);
  const { token } = await verRes.json();
  cfg.onToken?.(token);
  return token;
}

/** fetch with Bearer auth. On 401: refresh once and retry; a second 401
 *  (or failed refresh) notifies onAuthFailure and returns the 401 response. */
export async function authFetch(url, opts = {}, token) {
  const withAuth = t => ({ ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${t}` } });
  const res = await fetch(url, withAuth(token));
  if (res.status !== 401) return res;
  let newToken;
  try { newToken = await refreshToken(); }
  catch { return res; } // onAuthFailure already notified by refreshToken
  const retry = await fetch(url, withAuth(newToken));
  if (retry.status === 401) _cfg?.onAuthFailure?.();
  return retry;
}
