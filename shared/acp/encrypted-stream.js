// SPDX-License-Identifier: Apache-2.0
import { encrypt, decrypt } from '../crypto.js';

// Each endpoint contributes a fresh id. Authenticate both ids, the direction
// and the frame number so a delayed reply can't be accepted on a new channel.
// The relay sees the two random ids and opaque envelopes. It never holds keys.
export async function encryptedStream(stream, key, role) {
  if (!key) throw new Error('Remote ACP requires an encryption key');
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const local = crypto.randomUUID();
  await writer.write({ hello: local });
  const remote = (await reader.read()).value?.hello;
  if (typeof remote !== 'string' || !/^[a-f0-9-]{36}$/.test(remote) || local === remote)
    throw new Error('Invalid channel greeting');
  const ids = role === 'host' ? [local, remote] : [remote, local];
  const prefix = 'codette/acp/1/' + ids.join('/') + '/';
  const peer = role === 'host' ? 'client' : 'host';
  let sent = 0,
    received = 0;
  const send = async (value) => {
    const aad = prefix + role + '/' + sent++;
    await writer.write(await encrypt(key, JSON.stringify(value), aad));
  };
  const read = async () => {
    const { done, value } = await reader.read();
    if (done) return;
    const aad = prefix + peer + '/' + received++;
    return JSON.parse(await decrypt(key, value.nonce, value.ciphertext, aad));
  };

  // Prove possession of the account key before starting an adapter.
  await send('ready');
  if ((await read()) !== 'ready') throw new Error('Channel authentication failed');
  return {
    readable: new ReadableStream({
      async pull(controller) {
        const message = await read();
        if (message === undefined) controller.close();
        else controller.enqueue(message);
      },
      cancel: () => reader.cancel(),
    }),
    writable: new WritableStream({
      write: send,
      close: () => writer.close(),
      abort: () => writer.abort(),
    }),
  };
}
