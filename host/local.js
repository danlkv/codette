// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { serveSocket } from './socket.js';
import { createWorkspace } from './workspace.js';
import { createHistory } from './history.js';

// Keep the token out of request URLs. Browsers send a bearer header for HTTP
// and offer a second, unselected subprotocol for WebSocket authentication.
function localIdentity(token, cwd) {
  return (req) => {
    const listener = new URL('http://127.0.0.1:' + req.socket.localPort);
    if (req.headers.host !== listener.host) return null;
    const origin = req.headers.origin;
    if ((origin !== undefined || req.headers.upgrade) && origin !== listener.origin) return null;
    const protocols = req.headers['sec-websocket-protocol']?.split(/,\s*/);
    const authorized =
      req.headers.authorization === 'Bearer ' + token ||
      (req.headers.upgrade && protocols?.includes('acp') && protocols.includes('codette.' + token));
    return authorized ? { cwd } : null;
  };
}

export async function startLocalServices({ socket, agent = 'claude', web, port = '3000' }, loadNames) {
  if (!['claude', 'codex', 'demo'].includes(agent)) throw new Error('Choose --agent claude, codex or demo');
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('Expected --port between 0 and 65535');
  const cwd = await realpath(process.cwd());
  let startup, runtime, listener, closeSocket;
  let stopping = false;

  // Concurrent first connections share one workspace. HTTP reads never enter this path.
  async function start() {
    const { startWorkspace } = await import('./acp.js');
    const active = await startWorkspace(agent, cwd);
    try {
      await active.mux.createSession();
      runtime = active;
      return active.mux;
    } catch (error) {
      await active.close();
      throw error;
    }
  }

  async function connect(stream) {
    if (stopping) return;
    startup ??= start().catch((error) => {
      startup = undefined;
      throw error;
    });
    const mux = await startup;
    if (stopping) return;
    const peer = mux.device().connect(stream);
    await peer.closed;
  }

  async function close() {
    stopping = true;
    await Promise.all([listener?.close(), closeSocket?.()]);
    await startup?.catch(() => {});
    await runtime?.close();
  }

  try {
    if (typeof process.getuid === 'function' || socket !== undefined) {
      closeSocket = await serveSocket({ socket, cwd }, async (peer) => {
        const { socketStream } = await import('./acp.js');
        await connect(socketStream(peer));
      });
    }
    if (web) {
      const { serveCodette } = await import('../web/index.js');
      const { webSocketStream } = await import('../shared/acp/websocket.js');
      const token = randomBytes(32).toString('base64url');
      const history = createHistory({ root: cwd, loadNames });
      const workspace = createWorkspace({
        local: true,
        cwdFor: (id) =>
          id === 'workspace' || runtime?.mux.hasSession(id) || history.find(id) ? cwd : null,
      });
      listener = await serveCodette({
        local: true,
        hostname: '127.0.0.1',
        port: Number(port),
        authenticate: localIdentity(token, cwd),
        connectAgent: (_, ws) => connect(webSocketStream(ws)),
        history: {
          list: () => ({
            sessions: history.list(),
            hostCwd: cwd,
            chatCommand: closeSocket ? 'codette chat' + (socket ? ' --socket ' + socket : '') : null,
          }),
          page: history.page,
        },
        workspace,
      });
      console.log('Local web: http://127.0.0.1:' + listener.address.port + '/#token=' + token);
    } else if (!closeSocket) throw new Error('Local chat requires Unix sockets or --web');
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
