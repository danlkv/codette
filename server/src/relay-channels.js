// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

// Scoped to one authenticated host socket, never to a username alone.
// A browser can supply only frame data. The relay assigns and retires ids.
export function relayChannels(host) {
  const devices = new Map();
  const limit = 8 * 1024 * 1024;
  function send(frame) {
    if (host.readyState !== host.OPEN) return false;
    if (frame.type !== 'acp_close' && host.bufferedAmount > limit) return false;
    host.send(JSON.stringify(frame));
    return true;
  }
  return {
    open(ws) {
      const channel = randomUUID();
      if (!send({ type: 'acp_open', channel })) return ws.close(1013);
      devices.set(channel, ws);
      ws.on('message', (data, binary) => {
        if (devices.get(channel) !== ws) return;
        if (binary || !send({ type: 'acp_data', channel, data: data.toString() })) ws.close(1013);
      });
      ws.on('close', () => {
        if (devices.delete(channel)) send({ type: 'acp_close', channel });
      });
    },
    handle({ type, channel, data }) {
      if (type !== 'acp_data' && type !== 'acp_close') return false;
      const ws = devices.get(channel);
      if (!ws) return true;
      if (
        type === 'acp_close' ||
        typeof data !== 'string' ||
        data.length > limit ||
        ws.bufferedAmount > limit
      ) {
        ws.close(1011);
      } else if (ws.readyState === ws.OPEN) ws.send(data);
      return true;
    },
    disconnect() {
      for (const ws of devices.values()) ws.close(1012, 'Host disconnected');
      devices.clear();
    },
  };
}
