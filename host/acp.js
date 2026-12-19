// SPDX-License-Identifier: Apache-2.0
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';
import { startAdapter } from '../adapters/index.js';
import { AcpMultiplexer } from '../shared/acp/mux.js';
import { demoAgent } from '../cli/demo.js';

export function socketStream(socket) {
  return ndJsonStream(Writable.toWeb(socket), Readable.toWeb(socket));
}

// Both the standalone host and the one-terminal development CLI use this runtime.
export async function startWorkspace(agent, cwd) {
  const adapter = agent === 'demo' ? { stream: demoAgent(), stop() {} } : startAdapter(agent, cwd);
  const mux = new AcpMultiplexer(adapter.stream, { cwd, agentId: agent });
  async function close() {
    try {
      await mux.close();
    } finally {
      await adapter.stop();
    }
  }
  try {
    await mux.start();
    return { mux, close };
  } catch (error) {
    await close();
    throw error;
  }
}
