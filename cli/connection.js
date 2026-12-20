// SPDX-License-Identifier: Apache-2.0
import { realpath, stat } from 'node:fs/promises';
import { startWorkspace, socketStream } from '../host/acp.js';
import { connectSocket } from '../host/socket.js';
import { CodetteClient } from '../shared/acp/client.js';

export async function openSession({ mux: mode, agent, cwd, socket: name, session: sessionId }) {
  const cleanup = [];
  async function close() {
    for (const stop of cleanup.reverse()) await stop();
  }
  try {
    let target;
    if (mode === 'local') {
      if (name !== undefined) throw new Error('Use codette chat --socket NAME to join a host');
      cwd = await realpath(cwd ?? process.cwd());
      if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');
      agent ??= 'claude';
      const runtime = await startWorkspace(agent, cwd);
      cleanup.push(runtime.close);
      target = runtime.mux.device();
    } else {
      if (mode && (!mode.startsWith('unix:') || name !== undefined))
        throw new Error('Choose a host with --socket NAME or --mux unix:NAME');
      const socket = await connectSocket(name ?? mode?.slice(5), cwd);
      cleanup.push(() => socket.destroy());
      target = socketStream(socket);
    }

    const client = new CodetteClient(target, { cwd, agentId: agent });
    cleanup.push(() => client.disconnect());
    await client.start();
    let session;
    if (mode === 'local') {
      session = await client.create();
    } else {
      const sessions = await client.refresh();
      const ids = sessions.map((s) => s.sessionId);
      if (sessionId !== undefined && !ids.includes(sessionId))
        throw new Error('No live session ' + sessionId + ' on this host');
      if (sessionId === undefined && ids.length > 1)
        throw new Error('Choose a live session with --session ID: ' + ids.join(', '));
      session =
        sessionId === undefined && !ids.length
          ? await client.open()
          : await client.attach(sessionId ?? ids[0]);
      cwd = sessions.find((s) => s.sessionId === session.id)?.cwd ?? client.cwd;
    }
    return { client, session, cwd, close };
  } catch (error) {
    await close();
    throw error;
  }
}
