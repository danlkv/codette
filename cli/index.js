#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { createInterface, clearLine, cursorTo } from 'node:readline';
import { parseArgs } from 'node:util';
import { openSession } from './connection.js';

const usage = `npm run cli -- [--agent claude|codex|demo] [--cwd DIR] [--listen NAME]
npm run cli -- --mux unix:NAME

The default mux is local. Set CODETTE_MUX or pass --mux to override it.
A local CLI owns its session. Exit stops the adapter and disconnects other terminals.`;
const commands = '/status   /pending   /answer REQUEST OPTION   /cancel   /help   /quit';

// Agent output is data, including strings that look like terminal escapes.
const clean = (text) => String(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');

function chat({ client, session, cwd }, options) {
  const output = process.stdout;
  const rl = createInterface({ input: process.stdin, output, prompt: 'you > ' });
  const seen = new Map();
  let active;
  let closed = false;

  function print(text, partial = false) {
    if (closed) return;
    if (rl.terminal) {
      clearLine(output, 0);
      cursorTo(output, 0);
    }
    output.write(clean(text));
    if (!partial) {
      output.write('\n');
      active = undefined;
      if (rl.terminal) rl.prompt(true);
    }
  }
  function line(text) {
    if (active) {
      output.write('\n');
      active = undefined;
    }
    print(text);
  }
  function pending(requests) {
    for (const request of requests) {
      line('Permission ' + request.id + ' · ' + request.title);
      if (request.description) line(request.description);
      if (request.subject) line(JSON.stringify(request.subject, null, 2));
      request.options.forEach((option, i) =>
        line('  /answer ' + request.id + ' ' + (i + 1) + '   ' + option.name),
      );
    }
  }
  const report = (error) => line('Error: ' + error.message);
  line((session.agentId ?? options.mux) + ' · ' + cwd + ' · session ' + session.id);
  if (options.listen) line('Join from another terminal: npm run cli -- --mux unix:' + options.listen);
  if (session.agentId === 'demo')
    line('Offline demo. Type ask for a permission request, or any text to echo.');
  line(commands);

  const off = [
    session.notice.subscribe((text) => {
      if (text) line(text);
    }),
    session.transcript.subscribe((items) => {
      for (const item of items) {
        const key = item.toolCallId != null ? 'tool:' + item.toolCallId : 'msg:' + item.messageId;
        const previous = seen.get(key);
        if (previous === item) continue;
        seen.set(key, item);
        if (item.sessionUpdate === 'tool_call_update') {
          if (!previous || previous.status !== item.status)
            line('[tool] ' + (item.title ?? item.name ?? item.toolCallId) + ' ' + (item.status ?? ''));
          continue;
        }
        if (item.sessionUpdate !== 'agent_message' && item.sessionUpdate !== 'user_message') continue;
        const text = (m) =>
          (m?.content ?? [])
            .filter((c) => c.type === 'text')
            .map((c) => c.text)
            .join('');
        const next = text(item);
        const before = text(previous);
        if (!next || before === next) continue;
        const append = active === key && next.startsWith(before);
        if (!append && active) output.write('\n');
        const prefix = item.sessionUpdate === 'agent_message' ? 'agent > ' : 'prompt > ';
        // Keep streaming output on the same line until another event restores the input prompt.
        if (append) output.write(clean(next.slice(before.length)));
        else print(prefix + next, true);
        active = key;
      }
    }),
    session.state.subscribe((state) => {
      if (state === 'disconnected') {
        line('Disconnected from the host.');
        rl.close();
      } else if (state === 'idle' && active) line('[idle]');
    }),
    client.pending.subscribe((requests) => {
      if (requests.length) pending(requests);
    }),
  ];
  rl.on('SIGINT', () => {
    if (session.state.get() === 'idle' && !client.pending.get().length) rl.close();
    else session.cancel().catch(report);
  });
  rl.on('line', (input) => {
    const value = input.trim();
    if (active && !rl.terminal) output.write('\n');
    active = undefined;
    if (!value) return line(commands);
    if (value === '/quit') return rl.close();
    if (value === '/help') return line(commands);
    if (value === '/status') return line(session.id + ' · ' + session.state.get());
    if (value === '/pending')
      return client.pending.get().length ? pending(client.pending.get()) : line('No pending requests.');
    if (value === '/cancel') return void session.cancel().then(() => line('Interrupt requested.'), report);
    if (/^\/answer\b/.test(value)) {
      const match = /^\/answer (\d+) (\d+)$/.exec(value);
      const request = match && client.pending.get().find((p) => p.id === Number(match[1]));
      const option = request?.options[Number(match?.[2]) - 1];
      if (!option) return line('Use /pending to see valid choices.');
      session.respond(request.id, option.optionId).then(() => line('Answer sent.'), report);
      return;
    }
    if (value.startsWith('/')) return line(commands);
    if (client.pending.get().length) return line('Resolve the pending request first. Type /pending.');
    session.prompt(value).catch(report);
  });
  return new Promise((resolve) =>
    rl.once('close', () => {
      closed = true;
      off.forEach((unsubscribe) => unsubscribe());
      resolve();
    }),
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      agent: { type: 'string' },
      cwd: { type: 'string' },
      listen: { type: 'string' },
      mux: { type: 'string', default: process.env.CODETTE_MUX ?? 'local' },
    },
  });
  if (values.help) return console.log(usage);
  const connection = await openSession(values);
  try {
    await chat(connection, values);
  } finally {
    await connection.close();
  }
}
main().catch((error) => {
  console.error(clean(error.message));
  if (error.code === -32000) console.error('Check that the selected agent is logged in on the host.');
  process.exitCode = 1;
});
