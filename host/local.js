// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { realpathSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createIndex } from './dashboard/index.js';
import { createHarnessStatus } from './dashboard/status.js';
import { serveSocket } from './socket.js';
import { createWorkspace, inside } from './workspace.js';
import { hasOpenCode } from '../adapters/opencode.js';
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

// Route a device once, using its encrypted ACP initialize request. The relay
// never needs the agent name. Pass the original request on to the mux.
async function route(stream, fallback) {
  const reader = stream.readable.getReader();
  const { value: first, done } = await reader.read();
  if (done) return;
  if (first?.method !== 'initialize') throw new Error('Expected initialize');
  const readable = new ReadableStream({
    start(controller) {
      controller.enqueue(first);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: () => reader.cancel(),
  });
  return { id: first.params?._meta?.['codette/agentId'] ?? fallback, readable, writable: stream.writable };
}

export async function startLocalServices(options, loadNames, saveName, account) {
  const { local, socket, agent = 'claude', web, port = '3000', permissionMode, model } = options;
  const available = ['claude', 'codex'];
  if (hasOpenCode()) available.push('opencode');
  else if (agent === 'opencode') throw new Error('Run adapters/install-opencode.sh to install OpenCode ACP v2');
  if (agent !== 'demo' && !available.includes(agent)) throw new Error('Unknown agent: ' + agent);
  const agents = agent === 'demo' ? ['demo'] : [agent, ...available.filter(id => id !== agent)];
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('Expected --port between 0 and 65535');
  const cwd = realpathSync(process.cwd());
  const unrestricted = !!options['no-dir-privacy'];
  const starting = new Map(),
    runtimes = new Map();
  let listener,
    closeSocket,
    stopping = false;

  async function start(id) {
    const { startWorkspace } = await import('./acp.js');
    const runtime = await startWorkspace(id, cwd);
    runtimes.set(id, runtime);
    runtime.mux.signal.addEventListener('abort', () => {
      runtimes.delete(id);
      starting.delete(id);
    });
    return runtime.mux;
  }

  function services(history, privateLink) {
    function allowed(path, sessionId) {
      try {
        const dir = realpathSync(path);
        if (!statSync(dir).isDirectory()) return false;
        if (!privateLink && sessionId) return true;
        return unrestricted || inside(cwd, dir) || (!privateLink && inside('/tmp', dir));
      } catch {
        return false;
      }
    }

    async function connect(stream) {
      const target = await route(stream, agent);
      if (!target || stopping) return;
      const { id } = target;
      if (!agents.includes(id)) throw new Error('Unknown agent');
      if (!starting.has(id))
        starting.set(
          id,
          start(id).catch((error) => {
            starting.delete(id);
            throw error;
          }),
        );
      const mux = await starting.get(id);
      if (stopping) return;
      const peer = mux
        .device({
          allowed,
          configDefaults: {
            mode: id === 'claude' ? permissionMode : undefined,
            model: id === agent ? model : undefined,
          },
          savedCwd: (sessionId) =>
            !account?.active(sessionId) && history.find(sessionId)?.agentId === id && history.find(sessionId).cwd,
        })
        .connect(target);
      await peer.closed;
    }

    function liveCwd(id) {
      for (const { mux } of runtimes.values()) {
        const path = mux.cwdFor(id);
        if (path && allowed(path, id)) return path;
      }
    }

    const workspace = createWorkspace({
      local: privateLink,
      root: cwd,
      unrestricted,
      extraRoots: privateLink ? [] : ['/tmp'],
      cwdFor: (id) => (id === 'workspace' ? cwd : (liveCwd(id) ?? history.find(id)?.cwd)),
    });
    function list() {
      const names = loadNames();
      // A session the legacy relay protocol runs keeps its activity.
      const sessions = new Map(
        history.list(names).map((s) => [s.id, { ...s, agentState: !privateLink && account?.active(s.id) ? s.agentState : null }]),
      );
      for (const { mux } of runtimes.values()) {
        for (const live of mux.sessions()) {
          if (!allowed(live.cwd, live.id)) continue;
          const saved = sessions.get(live.id);
          sessions.set(live.id, {
            title: 'New session',
            name: names[live.id],
            ...saved,
            ...live,
            ts: saved?.ts ?? live.ts,
            saved: !!saved,
          });
        }
      }
      return {
        sessions: [...sessions.values()].sort((a, b) => b.ts - a.ts),
        hostCwd: cwd,
        agent,
        agents,
        agentRunning: runtimes.has(agent),
        chatCommand: closeSocket ? 'codette chat' + (socket ? ' --socket ' + socket : '') : null,
      };
    }
    function rename({ sessionId, name }) {
      if (!history.find(sessionId) && !liveCwd(sessionId) && !(!privateLink && account?.active(sessionId)))
        throw new Error('Unknown session');
      if (name != null && (typeof name !== 'string' || name.length > 1000)) throw new Error('Invalid name');
      saveName(sessionId, name || null);
      return { ok: true };
    }
    function remove({ sessionId }) {
      const file = history.find(sessionId)?.file;
      if (liveCwd(sessionId) || account?.active(sessionId))
        throw new Error('Stop the session before deleting it');
      if (!file) throw new Error('Unknown session');
      unlinkSync(file);
      saveName(sessionId, null);
      return { ok: true };
    }
    return { connect, workspace, history: { list, page: history.page, rename, remove } };
  }

  async function close() {
    stopping = true;
    await Promise.all([listener?.close(), closeSocket?.()]);
    await Promise.allSettled(starting.values());
    await Promise.all([...runtimes.values()].map((r) => r.close()));
  }

  const localHistory = createHistory({ root: unrestricted ? undefined : cwd, loadNames });
  const localServices = services(localHistory, true);
  try {
    if (typeof process.getuid === 'function' || socket !== undefined) {
      const serving = serveSocket({ socket, cwd }, async (peer) => {
        const { socketStream } = await import('./acp.js');
        await localServices.connect(socketStream(peer));
      });
      // With a relay account the socket is optional: another host may own it.
      closeSocket = account
        ? await serving.catch((error) => console.error('Local chat unavailable: ' + error.message))
        : await serving;
    }
    if (web) {
      const { serveCodette } = await import('../web/index.js');
      const { webSocketStream } = await import('../shared/acp/websocket.js');
      const token = randomBytes(32).toString('base64url');
      const home = homedir();
      const index = createIndex({
        home,
        projectsDir: join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'),
      });
      const status = createHarnessStatus({ hostStartedAt: Date.now() });
      listener = await serveCodette({
        local: true,
        hostname: '127.0.0.1',
        port: Number(port),
        authenticate: localIdentity(token, cwd),
        connectAgent: (_, ws) => localServices.connect(webSocketStream(ws)),
        history: localServices.history,
        workspace: localServices.workspace,
        dashboard: {
          status: () => status.get(),
          async summaries(ids) {
            const allowed = new Set(localHistory.list().map((s) => s.id));
            const { activity, sessions } = await index.summaries({
              ids: ids.filter((id) => allowed.has(id)),
            });
            return { activity: activity.filter((s) => allowed.has(s.id)), sessions };
          },
        },
      });
      console.log('Local web: http://127.0.0.1:' + listener.address.port + '/#token=' + token);
    } else if (local && !closeSocket) throw new Error('Local chat requires Unix sockets or --web');
    return { close, ...(account ? services(account.history, false) : localServices) };
  } catch (error) {
    await close();
    throw error;
  }
}
