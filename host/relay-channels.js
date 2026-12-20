// SPDX-License-Identifier: Apache-2.0
import { encryptedStream } from '../shared/acp/encrypted-stream.js';

// One stream per browser on this generation of the outbound host socket.
// Queue early frames until the adapter starts. Never block another device.
export function relayChannels({ send, connect, key }) {
  const devices = new Map();

  function open(channel) {
    if (!key || devices.size >= 128) return send({ type: 'acp_close', channel });
    let input;
    const readable = new ReadableStream(
      {
        start(controller) {
          input = controller;
        },
      },
      { highWaterMark: 8 * 1024 * 1024, size: (data) => data.length },
    );
    const device = {
      receive(data) {
        if (typeof data !== 'string' || data.length > input.desiredSize) return close();
        input.enqueue(data);
      },
      close,
    };
    devices.set(channel, device);
    const timeout = setTimeout(close, 15000);
    function close(notify = true) {
      if (devices.get(channel) !== device) return;
      devices.delete(channel);
      clearTimeout(timeout);
      try {
        input.close();
      } catch {
        /* reader already cancelled */
      }
      if (notify) send({ type: 'acp_close', channel });
    }
    const stream = {
      readable: readable.pipeThrough(
        new TransformStream({
          transform(data, controller) {
            controller.enqueue(JSON.parse(data));
          },
        }),
      ),
      writable: new WritableStream({
        write(message) {
          if (
            devices.get(channel) !== device ||
            !send({ type: 'acp_data', channel, data: JSON.stringify(message) })
          )
            throw new Error('Channel closed');
        },
        close,
        abort: () => close(),
      }),
    };
    async function run() {
      const secure = await encryptedStream(stream, key, 'host');
      clearTimeout(timeout);
      if (devices.get(channel) === device) await connect(secure);
    }
    run()
      .catch(() => {})
      .finally(close);
  }

  return {
    handle({ type, channel, data }) {
      if (!['acp_open', 'acp_data', 'acp_close'].includes(type)) return false;
      if (typeof channel !== 'string' || channel.length > 64) return true;
      const device = devices.get(channel);
      if (type === 'acp_open' && !device) open(channel);
      if (type === 'acp_data') device?.receive(data);
      if (type === 'acp_close') device?.close(false);
      return true;
    },
    disconnect() {
      for (const device of devices.values()) device.close(false);
    },
  };
}
