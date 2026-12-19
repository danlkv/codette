// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { mkdir, lstat, realpath, stat } from 'node:fs/promises';
import { createServer, createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';
import { startAdapter } from '../adapters/index.js';
import { AcpMultiplexer } from '../shared/acp/mux.js';
import { CodetteClient } from '../shared/acp/client.js';
import { demoAgent } from './demo.js';

async function socketPath(name) {
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name))
    throw new Error('Use a short socket name with letters, digits, - or _');
  if (!process.getuid) throw new Error('Shared terminals require Unix sockets');
  const dir = join(homedir(), '.codette-sockets');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('Expected a private directory owned by this user: ' + dir);
  }
  const path = join(dir, name + '.sock');
  if (Buffer.byteLength(path) > 103) throw new Error('Socket path too long: ' + path);
  return path;
}

function stream(socket) {
  return ndJsonStream(Writable.toWeb(socket), Readable.toWeb(socket));
}

// Only this composition root knows whether the client owns the mux.
export async function openSession({ mux: mode, agent, cwd, listen }) {
  const cleanup = [];
  async function close() {
    for (const stop of cleanup.reverse()) await stop();
  }
  try {
    let target;
    if (mode === 'local') {
      cwd = await realpath(cwd ?? process.cwd());
      if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');
      agent ??= 'claude';
      const adapter = agent === 'demo' ? { stream: demoAgent(), stop() {} } : startAdapter(agent, cwd);
      cleanup.push(() => adapter.stop());
      const mux = new AcpMultiplexer(adapter.stream, { cwd });
      cleanup.push(() => mux.close());
      await mux.start();
      target = mux.device();
      if (listen) {
        const path = await socketPath(listen);
        const peers = new Set();
        const server = createServer((socket) => {
          peers.add(socket);
          socket.on('close', () => peers.delete(socket));
          const peer = mux.device().connect(stream(socket));
          peer.closed.then(() => socket.destroy());
        });
        server.listen(path);
        await once(server, 'listening');
        cleanup.push(() => {
          server.close();
          for (const peer of peers) peer.destroy();
        });
      }
    } else {
      if (!mode.startsWith('unix:') || listen || agent || cwd) {
        throw new Error('Use --mux local [--agent NAME] [--cwd DIR] [--listen NAME] or --mux unix:NAME');
      }
      const socket = createConnection(await socketPath(mode.slice(5)));
      cleanup.push(() => socket.destroy());
      await once(socket, 'connect');
      target = stream(socket);
    }

    const client = new CodetteClient(target, { cwd, agentId: agent });
    cleanup.push(() => client.disconnect());
    await client.start();
    let session;
    if (mode === 'local') {
      session = await client.create();
    } else {
      const sessions = await client.refresh();
      if (sessions.length !== 1) throw new Error('Expected one live session in the listening CLI');
      cwd = sessions[0].cwd;
      session = await client.attach(sessions[0].sessionId, { cwd });
    }
    return { client, session, cwd, close };
  } catch (error) {
    await close();
    throw error;
  }
}
