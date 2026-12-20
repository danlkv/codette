// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, lstat, realpath, unlink } from 'node:fs/promises';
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

function listen(server, path) {
  server.listen(path);
  return once(server, 'listening');
}

// True for a socket file that nothing listens on. Other files are kept.
async function abandoned(path) {
  if (!(await lstat(path)).isSocket()) return false;
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(false);
    });
    probe.once('error', (error) => resolve(error.code === 'ECONNREFUSED'));
  });
}

export async function serveSocket({ socket: name, cwd }, connect) {
  const path = await socketPath(name, cwd);
  const peers = new Set();
  const server = createServer(async (socket) => {
    peers.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => peers.delete(socket));
    try {
      await connect(socket);
    } catch (error) {
      console.error('Local chat:', error.message);
    } finally {
      socket.destroy();
    }
  });
  try {
    await listen(server, path);
  } catch (error) {
    // A host that was killed leaves its socket file. Nothing answers on it.
    if (error.code !== 'EADDRINUSE' || !(await abandoned(path))) {
      if (error.code === 'EADDRINUSE')
        throw new Error(
          'Socket already in use: ' + path + '. Join with codette chat or choose another --socket.',
        );
      throw error;
    }
    await unlink(path);
    await listen(server, path);
  }
  console.log('Local chat ready: codette chat' + (name ? ' --socket ' + name : '') + ' · ' + cwd);
  return async function close() {
    server.close();
    for (const peer of peers) peer.destroy();
  };
}
