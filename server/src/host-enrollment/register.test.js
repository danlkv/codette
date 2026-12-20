// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mountHostEnrollmentRoutes, pendingStore } from './register.js';

async function serve(t) {
  const app = express();
  mountHostEnrollmentRoutes(app, { serverIssuer: 'http://x', providers: [], providersByIss: new Map() });
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  return (state) => fetch(`http://127.0.0.1:${server.address().port}/register/status?state=${state}`);
}

// The CLI polls before the browser opens /register/start, so an unknown
// state must not look final.
test('status of a state the server has not seen is not found', async (t) => {
  const status = await serve(t);
  const res = await status('a');
  assert.equal(res.status, 404);
});

test('status of a pending state past its expiry is expired', async (t) => {
  const status = await serve(t);
  pendingStore.set('b', { expires: Date.now() - 1 });
  const res = await status('b');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'expired' });
});
