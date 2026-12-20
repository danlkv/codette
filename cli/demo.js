// SPDX-License-Identifier: Apache-2.0
import { agent } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { initialize } from '../shared/acp/session.js';

// A local ACP peer for exercising the CLI without credentials or model calls.
export function demoAgent() {
  let turn = 0;
  let sessions = 0;
  return agent()
    .onRequest('initialize', () => ({ ...initialize, capabilities: { session: {} } }))
    .onRequest('session/new', () => ({ sessionId: ++sessions === 1 ? 'demo' : 'demo-' + sessions }))
    .onRequest('session/prompt', async ({ params, client }) => {
      const { sessionId, prompt } = params;
      const messageId = String(++turn);
      const send = (update) => client.notify('session/update', { sessionId, update });
      await send({ sessionUpdate: 'user_message', messageId, content: prompt });
      const text = prompt[0].text;
      let reply = 'Echo: ' + text;
      if (text === 'question') {
        await send({ sessionUpdate: 'state_update', state: 'requires_action' });
        const { action, content } = await client.request('elicitation/create', {
          mode: 'form',
          sessionId,
          message: 'Which color should I use?',
          requestedSchema: {
            type: 'object',
            properties: {
              question_0: {
                type: 'string',
                title: 'Color',
                oneOf: [
                  { const: 'red', title: 'Red' },
                  { const: 'blue', title: 'Blue' },
                ],
              },
              question_0_custom: { type: 'string', title: 'Other' },
            },
          },
        });
        const color = content?.question_0 ?? content?.question_0_custom;
        reply = action === 'accept' && color ? 'Selected color: ' + color : 'Question skipped.';
      } else if (text === 'ask') {
        await send({ sessionUpdate: 'state_update', state: 'requires_action' });
        const { outcome } = await client.request('session/request_permission', {
          sessionId,
          title: 'Allow the demo to print a greeting?',
          options: [
            { optionId: 'yes', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'no', kind: 'reject_once', name: 'Deny' },
          ],
        });
        reply = outcome.optionId === 'yes' ? 'Hello from Codette!' : 'Greeting skipped.';
      }
      await send({
        sessionUpdate: 'agent_message',
        messageId: 'reply-' + messageId,
        content: [{ type: 'text', text: reply }],
      });
      await send({ sessionUpdate: 'state_update', state: 'idle' });
      return { messageId };
    })
    .onRequest('session/close', () => ({}))
    .onNotification('session/cancel', () => {});
}
