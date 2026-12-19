// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, lstat, realpath, stat } from 'node:fs/promises';
import { createServer, createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function socketPath(name, cwd) {
  if (typeof process.getuid !== 'function') throw new Error('Local chat requires Unix sockets');
  if (name === undefined) {
    const workspace = await realpath(cwd);
    name = 'cwd-' + createHash('sha256').update(workspace).digest('hex').slice(0, 20);
  }
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name))
    throw new Error('Use a short socket name with letters, digits, - or _');
  const dir = join(homedir(), '.codette-sockets');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('Expected a private directory owned by this user: ' + dir);
  const path = join(dir, name + '.sock');
  if (Buffer.byteLength(path) > 103) throw new Error('Socket path too long: ' + path);
  return path;
}

export async function connectSocket(name, cwd = process.cwd()) {
  const path = await socketPath(name, cwd);
  const socket = createConnection(path);
  try {
    await once(socket, 'connect');
    return socket;
  } catch (error) {
    socket.destroy();
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
      throw new Error(
        'No host at ' +
          path +
          '. Start codette --local' +
          (name ? ' --socket ' + name : ' in this workspace') +
          '.',
      );
    }
    throw error;
  }
}

export async function serveSocket({ socket: name, agent = 'claude', cwd = process.cwd() }) {
  if (!['claude', 'codex', 'demo'].includes(agent)) throw new Error('Choose --agent claude, codex or demo');
  cwd = await realpath(cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');
  const path = await socketPath(name, cwd);
  const peers = new Set();
  let workspace;

  // A relay-only host needn't launch an agent. Concurrent first connections share
  // the same startup promise, and the session survives the last disconnect.
  async function start() {
    const { startWorkspace, socketStream } = await import('./acp.js');
    const runtime = await startWorkspace(agent, cwd);
    try {
      await runtime.mux.createSession();
      return { ...runtime, socketStream };
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }
  const server = createServer(async (socket) => {
    peers.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => peers.delete(socket));
    try {
      workspace ??= start().catch((error) => {
        workspace = undefined;
        throw error;
      });
      const { mux, socketStream } = await workspace;
      if (socket.destroyed) return;
      const peer = mux.device().connect(socketStream(socket));
      await peer.closed;
    } catch (error) {
      console.error('Local chat:', error.message);
    } finally {
      socket.destroy();
    }
  });
  server.listen(path);
  try {
    await once(server, 'listening');
  } catch (error) {
    if (error.code === 'EADDRINUSE')
      throw new Error(
        'Socket already in use: ' + path + '. Join with codette chat or choose another --socket.',
      );
    throw error;
  }
  console.log('Local chat ready: codette chat' + (name ? ' --socket ' + name : '') + ' · ' + cwd);
  return async function close() {
    server.close();
    for (const peer of peers) peer.destroy();
    const runtime = await workspace?.catch(() => undefined);
    await runtime?.close();
  };
}
