// SPDX-License-Identifier: Apache-2.0
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';

// Only the Messages API is scripted. The Claude adapter and SDK decide when
// to ask the user, check permissions, execute tools and record the session.
export async function scriptedModel(t, respond) {
  let serial = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/messages') return res.writeHead(404).end();

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages, model, tools, stream } = JSON.parse(Buffer.concat(chunks));
    // The SDK also requests short titles without tools. These are independent
    // of the conversation and may arrive in either order.
    const block = tools?.length
      ? respond(messages, { messages, model })
      : { type: 'text', text: 'Choose a color' };
    const usage = { input_tokens: 20, output_tokens: 10 };
    const message = {
      id: 'msg_' + ++serial,
      type: 'message',
      role: 'assistant',
      model,
      content: [block],
      stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage,
    };
    if (!stream)
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(message));

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function emit(type, data) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    }
    const tool = block.type === 'tool_use';
    emit('message_start', { message: { ...message, content: [], stop_reason: null } });
    emit('content_block_start', {
      index: 0,
      content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' },
    });
    emit('content_block_delta', {
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    emit('content_block_stop', { index: 0 });
    emit('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage });
    emit('message_stop', {});
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    ANTHROPIC_API_KEY: 'local-test-only',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

// An isolated Codex login and a loopback Responses endpoint. The real adapter
// still negotiates the model, runs the turn and writes the thread.
export async function scriptedCodex(t, home, requests) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const id = 'resp_' + requests.length;
    const first = requests.length === 1;
    const message = {
      type: 'message',
      id: 'msg_' + requests.length,
      role: 'assistant',
      phase: first ? 'commentary' : 'final_answer',
      content: [{ type: 'output_text', text: first ? 'Printing a test marker.' : 'Hello from the local provider.', annotations: [] }],
    };
    const output = [message];
    if (first) output.push({
      type: 'function_call', id: 'fc_marker', call_id: 'call_marker', name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'printf marker' }), status: 'completed',
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (data) => res.write('event: ' + data.type + '\ndata: ' + JSON.stringify(data) + '\n\n');
    send({ type: 'response.created', response: { id, status: 'in_progress' } });
    send({ type: 'response.output_item.added', output_index: 0, item: { ...message, content: [] } });
    send({
      type: 'response.output_text.delta',
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: message.content[0].text,
    });
    send({ type: 'response.output_item.done', output_index: 0, item: message });
    if (first) {
      send({ type: 'response.output_item.added', output_index: 1, item: output[1] });
      send({ type: 'response.output_item.done', output_index: 1, item: output[1] });
    }
    send({
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  await writeFile(
    join(home, 'auth.json'),
    JSON.stringify({ OPENAI_API_KEY: 'local-test-only', auth_mode: 'apikey' }),
  );
  await writeFile(
    join(home, 'config.toml'),
    [
      'model_provider = "localtest"',
      '[model_providers.localtest]',
      'name = "localtest"',
      'base_url = "' + base + '"',
      'wire_api = "responses"',
      'requires_openai_auth = true',
    ].join('\n'),
  );
  return { MODEL_PROVIDER: 'localtest', OPENAI_BASE_URL: base, NO_BROWSER: '1' };
}
