// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Exercise the real OpenCode CLI against a loopback OpenAI-compatible provider.
export async function openCodeModel(t, home, bin) {
  let called = false;
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const request = JSON.parse(Buffer.concat(body));
    const run = !called && request.tools?.some(tool => tool.function.name === 'shell');
    if (run) called = true;
    const delta = run ? {
      tool_calls: [{ index: 0, id: 'call_marker', type: 'function', function: {
        name: 'shell', arguments: JSON.stringify({ command: 'printf oc_marker', description: 'Print marker' }),
      } }],
    } : { content: 'OpenCode test reply' };
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: run ? 'tool_calls' : 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const config = join(home, 'config');
  await mkdir(config);
  await writeFile(join(home, 'models.json'), '{}');
  await writeFile(join(config, 'opencode.json'), JSON.stringify({
    update: 'disable', model: 'test/test-model',
    permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
    providers: { test: {
      name: 'Test', package: 'aisdk:@ai-sdk/openai-compatible',
      settings: { apiKey: 'test', baseURL: 'http://127.0.0.1:' + server.address().port + '/v1' },
      models: { 'test-model': {
        name: 'Test', capabilities: { tools: true, input: ['text'], output: ['text'] },
        cost: { input: 0, output: 0 }, limit: { context: 100000, output: 10000 },
      } },
    } },
  }));
  return {
    CODETTE_OPENCODE_BIN: bin, OPENCODE_CONFIG_DIR: config, OPENCODE_TEST_HOME: home,
    OPENCODE_DISABLE_MODELS_FETCH: 'true', OPENCODE_MODELS_PATH: join(home, 'models.json'),
    OPENCODE_DISABLE_FILEWATCHER: 'true',
  };
}
