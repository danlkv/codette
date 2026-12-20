// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { generateTestKeypair, headlessRegister } from '../enrollment-flow.js';

export async function relay(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cdt-relay-'));
  const providers = join(dir, 'providers.json');
  await writeFile(providers, JSON.stringify({ providers: [{ kind: 'trial', label: 'Trial' }] }));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  let server;
  const output = [];
  async function start() {
    server = spawn(process.execPath, [fileURLToPath(new URL('../../server/src/index.js', import.meta.url))], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        PORT: String(port),
        PUBLIC_URL: base,
        CODETTE_DATA_DIR: dir,
        CODETTE_OIDC_PROVIDERS_FILE: providers,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => {
      server.once('exit', () => reject(new Error('Relay exited before listening')));
      server.stdout.on('data', (data) => {
        output.push(data.toString());
        if (data.toString().includes('listening on port')) resolve();
      });
    });
  }
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode) return;
    const done = once(server, 'exit');
    server.kill();
    await done;
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await start();
  async function enroll(username) {
    const pair = await generateTestKeypair();
    t.after(() => rm(pair.dir, { recursive: true, force: true }));
    await headlessRegister({ serverBase: base, username, ...pair });
    return {
      CODETTE_SERVER_URL: base.replace('http:', 'ws:'),
      CODETTE_USERNAME: username,
      CODETTE_PASSWORD: 'test-only-' + username,
      CODETTE_DATA_HOME: pair.dir,
    };
  }
  return { base, enroll, output, stop, start };
}

export async function login(page, base, env) {
  await page.goto(base + '/');
  await page.getByLabel('Username').fill(env.CODETTE_USERNAME);
  await page.locator('input[autocomplete=current-password]').fill(env.CODETTE_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.brand')).toHaveText('codette');
  await expect(page.locator('.dot.ai')).toHaveAttribute('title', /Demo|Claude/);
}
