// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminal } from '../terminal.js';
import assert from 'node:assert/strict';
import { client } from '@agentclientprotocol/sdk/experimental/v2';
import { initialize } from '../../../shared/acp/session.js';
import { AcpMultiplexer } from '../../../shared/acp/mux.js';
import { CodetteClient } from '../../../shared/acp/client.js';
import { isolatedAdapter } from './adapter.js';

for (const name of ['claude', 'codex']) {
  test(
    name === 'claude'
      ? 'Claude resumes a live session with empty replay'
      : 'Codex negotiates v2 and requires authentication before listing sessions',
    { timeout: 20000 },
    async (t) => {
      const { cwd, stream } = await isolatedAdapter(t, name);
      const events = [];
      const conn = client()
        .onNotification('session/update', ({ params }) => events.push(params))
        .connect(stream);
      const init = await conn.agent.request('initialize', initialize);
      assert.equal(init.protocolVersion, 2);
      assert.ok(init.capabilities.session);
      t.diagnostic(JSON.stringify({ agent: init.info, session: init.capabilities.session }));
      if (name === 'codex') {
        await assert.rejects(conn.agent.request('session/list', { cwd }), { code: -32000 });
        conn.close();
        return;
      }
      const { sessions } = await conn.agent.request('session/list', { cwd });
      assert.deepEqual(sessions, []);
      const { sessionId } = await conn.agent.request('session/new', { cwd });
      events.length = 0;
      await conn.agent.request('session/resume', { sessionId, cwd, replayFrom: { type: 'start' } });
      const kinds = events.filter((e) => e.sessionId === sessionId).map((e) => e.update.sessionUpdate);
      assert.equal(kinds.filter((k) => k === 'replay_complete').length, 1);
      assert.ok(kinds.indexOf('state_update') > kinds.indexOf('replay_complete'));
      await conn.agent.request('session/close', { sessionId });
      conn.close();
    },
  );
}

test(
  'two Codette clients share a Claude session over one stdio connection',
  { timeout: 20000 },
  async (t) => {
    const { cwd, stream } = await isolatedAdapter(t, 'claude');
    const mux = new AcpMultiplexer(stream, { cwd });
    await mux.start();
    try {
      const connect = () => new CodetteClient(mux.device(), { cwd, agentId: 'claude' }).start();
      const laptop = await connect();
      const phone = await connect();
      const session = await laptop.create();
      const [visible] = await phone.refresh();
      assert.equal(visible.sessionId, session.id);
      laptop.disconnect();
      const attached = await phone.attach(session.id);
      assert.equal(attached.state.get(), 'idle');
      await attached.detach();
      phone.disconnect();
    } finally {
      mux.close();
    }
  },
);

test('concurrent chats open one Claude session and can both leave', { timeout: 20000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codette-chats-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const host = terminal(t, home, ['--local']);
  await host.wait('Local chat ready');
  const joinChat = async () => {
    const chat = terminal(t, home, ['chat']);
    await chat.wait('/pending');
    const output = await chat.quit();
    assert.match(output, /claude · .* · session /);
    return output.match(/ · session (\S+)/)[1];
  };
  const [first, second] = await Promise.all([joinChat(), joinChat()]);
  assert.equal(second, first);
  assert.equal(await joinChat(), first);
  await host.stop();
});
