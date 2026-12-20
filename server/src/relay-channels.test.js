// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { relayChannels } from './relay-channels.js';

class Socket extends EventEmitter {
  OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  sent = [];
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

test('channel ids belong to a single device on a single host connection', () => {
  const host = new Socket(),
    old = new Socket(),
    fresh = new Socket();
  const channels = relayChannels(host);
  channels.open(old);
  const previous = JSON.parse(host.sent[0]).channel;
  old.close();
  assert.deepEqual(JSON.parse(host.sent[1]), { type: 'acp_close', channel: previous });
  channels.open(fresh);
  const channel = JSON.parse(host.sent[2]).channel;
  assert.notEqual(channel, previous);
  const data = JSON.stringify({ type: 'acp_close', channel: previous });
  fresh.emit('message', data, false);
  assert.deepEqual(JSON.parse(host.sent[3]), { type: 'acp_data', channel, data });
  channels.handle({ type: 'acp_data', channel: previous, data: 'late' });
  relayChannels(new Socket()).handle({ type: 'acp_data', channel, data: 'wrong host' });
  channels.handle({ type: 'acp_data', channel, data: 'current' });
  assert.deepEqual(fresh.sent, ['current']);
  channels.disconnect();
  assert.equal(fresh.readyState, 3);
});

test('a slow browser disconnects without stalling another channel', () => {
  const host = new Socket(),
    slow = new Socket(),
    fast = new Socket();
  const channels = relayChannels(host);
  channels.open(slow);
  channels.open(fast);
  slow.bufferedAmount = 10 * 1024 * 1024;
  for (const open of host.sent.slice()) {
    channels.handle({ type: 'acp_data', channel: JSON.parse(open).channel, data: 'update' });
  }
  assert.equal(slow.readyState, 3);
  assert.deepEqual(fast.sent, ['update']);
  assert.equal(fast.readyState, fast.OPEN);
});
