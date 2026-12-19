// SPDX-License-Identifier: Apache-2.0

// One JSON-RPC message per text frame, in both the browser and Node.
export function webSocketStream(socket) {
  const readable = new ReadableStream(
    {
      start(controller) {
        socket.onmessage = ({ data }) => {
          try {
            if (typeof data !== 'string') throw new Error('Expected a text frame');
            controller.enqueue(JSON.parse(data));
            if (controller.desiredSize <= 0) socket.close(4008, 'Reader fell behind');
          } catch {
            socket.close(4007, 'Invalid JSON');
          }
        };
        socket.onclose = () => controller.close();
      },
      cancel() {
        socket.onmessage = socket.onclose = null;
        socket.close();
      },
    },
    { highWaterMark: 1024 },
  );
  const writable = new WritableStream({
    write(message) {
      if (socket.readyState !== 1 || socket.bufferedAmount > 8 * 1024 * 1024) {
        socket.close();
        throw new Error('WebSocket unavailable');
      }
      socket.send(JSON.stringify(message));
    },
    close() {
      socket.close();
    },
    abort() {
      socket.close();
    },
  });
  return { readable, writable };
}
