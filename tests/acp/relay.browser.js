// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { expect } from '@playwright/test';
import { terminal } from './terminal.js';
import { relay, login } from './relay.js';

test(
  'encrypted browser channels rejoin the terminal and local web after relay restart',
  { timeout: 60000 },
  async (t) => {
    const server = await relay(t);
    const env = await server.enroll('alice');
    const home = await mkdtemp(join(tmpdir(), 'cdt-remote-'));
    const cwd = join(home, 'workspace');
    await mkdir(cwd);
    const host = terminal(t, home, ['--web', '--port', '0', '--agent', 'demo'], cwd, env);
    t.after(async () => {
      try {
        await host.stop();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
    const out = await host.wait('host connected to server');
    const localUrl = out.match(/Local web: (\S+)/)[1];
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const frames = [],
      errors = [];
    async function remote() {
      const page = await (await browser.newContext()).newPage();
      page.setDefaultTimeout(8500);
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('websocket', (ws) => {
        for (const event of ['framesent', 'framereceived'])
          ws.on(event, (frame) => frames.push(JSON.parse(frame.payload)));
      });
      await login(page, server.base, env);
      await expect(page.locator('.dot.ai')).toHaveAttribute('title', 'Demo');
      return page;
    }
    const laptop = await remote();
    assert.equal(frames.length, 0);
    const submit = async (page, text) => {
      await page.locator('textarea').fill(text);
      await page.locator('textarea').press('Enter');
    };
    await submit(laptop, 'ask');
    const allow = (page) => page.getByRole('button', { name: 'Allow once' });
    await expect(allow(laptop)).toBeVisible();
    const phone = await remote();
    const local = await browser.newPage();
    await local.goto(localUrl);
    await expect(allow(phone)).toBeVisible();
    await expect(allow(local)).toBeVisible();
    const cli = terminal(t, home, ['chat'], cwd);
    await cli.wait('Allow once');

    await server.stop();
    await expect(allow(local)).toBeVisible();
    await expect(laptop.locator('.dot.on').filter({ hasText: 'ws' })).toHaveCount(0);
    await server.start();
    for (const page of [laptop, phone]) {
      await expect(page.locator('.dot.on').filter({ hasText: 'ws' })).toHaveCount(1, { timeout: 15000 });
    }
    await expect(allow(laptop)).toBeVisible({ timeout: 15000 });
    await expect(allow(phone)).toBeVisible({ timeout: 15000 });
    await allow(phone).click();
    await cli.wait('Hello from Codette!');
    for (const page of [local, laptop, phone]) {
      await expect(page.getByText('Hello from Codette!', { exact: true })).toBeVisible();
      await expect(allow(page)).toHaveCount(0);
    }
    await phone.close();
    await submit(laptop, 'private message after reconnect');
    await cli.wait('Echo: private message after reconnect');
    await expect(local.getByText('Echo: private message after reconnect')).toBeVisible();
    // After a reload the laptop rejoins; the demo agent keeps no saved
    // history, so only later messages appear.
    // A slow first list used to let a keystroke land in the new-chat
    // draft before the URL's session was restored.
    const list = Promise.withResolvers();
    await laptop.route('**/api/sessions', async route => {
      await list.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await laptop.reload();
      await expect(laptop.locator('textarea')).toHaveAttribute('readonly', '');
    } finally {
      list.resolve();
    }
    await submit(laptop, 'private message after reload');
    await expect(laptop.getByText('Echo: private message after reload')).toBeVisible();
    await cli.quit();
    assert.deepEqual(errors, []);
    assert.ok(frames.length > 20);
    for (const frame of frames)
      assert.deepEqual(Object.keys(frame).sort(), frame.hello ? ['hello'] : ['ciphertext', 'nonce']);
    assert.doesNotMatch(JSON.stringify(frames), /private message|session\/|Hello from Codette/);
    assert.doesNotMatch(server.output.join(''), /private message|Hello from Codette/);

    // The older client is still reachable with `?acp=0`.
    const legacy = await laptop.context().newPage();
    const legacySocket = legacy.waitForEvent('websocket');
    await legacy.goto(server.base + '/?acp=0');
    assert.match((await legacySocket).url(), /\/ws\?token=/);
    const summaries = legacy.waitForResponse((r) => r.url().includes('/api/session_summaries'));
    await legacy.getByTitle('Open dashboard').click();
    await expect(legacy.getByRole('region', { name: 'Dashboard' })).toBeVisible();
    assert.equal((await summaries).status(), 200);
    await legacy.getByTitle('Close dashboard').last().click();
    await expect(legacy.locator('textarea')).toBeVisible();
  },
);
