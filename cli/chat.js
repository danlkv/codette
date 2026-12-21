// SPDX-License-Identifier: Apache-2.0
import { createInterface, clearLine, cursorTo } from 'node:readline';
import { parseArgs } from 'node:util';
import { formDraft } from './form.js';
import { openSession } from './connection.js';
import { savedMessages } from './saved.js';

const commands = '/status   /pending   /answer REQUEST VALUE   /decline REQUEST   /cancel   /help   /quit';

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
  const drafts = new Map();
  function pending(requests) {
    for (const request of requests) {
      if (request.method === 'elicitation/create') {
        if (!drafts.has(request.id)) drafts.set(request.id, formDraft(request));
        drafts.get(request.id).show(line);
        continue;
      }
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
  if (session.agentId === 'demo')
    line('Offline demo. Type ask for a permission, question for a form, or any other text to echo.');
  line(commands);
  // Joining delivers only later updates, so print the saved ones first.
  for (const [key, { kind, text }] of savedMessages(session.id)) {
    if (kind === 'tool') {
      line('[tool] ' + text);
      continue;
    }
    line((kind === 'agent' ? 'agent > ' : 'prompt > ') + text);
    seen.set(key, { content: [{ type: 'text', text }] });
  }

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
      if (state === 'disconnected' || state === 'stopped') {
        line(state === 'stopped' ? 'Session stopped.' : 'Disconnected from the host.');
        rl.close();
      } else if (state === 'idle' && active) line('[idle]');
    }),
    client.pending.subscribe((requests) => {
      for (const id of drafts.keys()) {
        if (!requests.some((r) => r.id === id)) drafts.delete(id);
      }
      pending(requests);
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
    if (/^\/(answer|decline)\b/.test(value)) {
      const match = /^\/(answer|decline)\s+(\d+)(?:\s+(.+))?$/.exec(value);
      const request = match && client.pending.get().find((p) => p.id === Number(match[2]));
      if (!request) return line('Use /pending to see valid choices.');
      const [, command, , input] = match;
      const draft = drafts.get(request.id);
      let answer;
      if (command === 'decline' && draft && !input) {
        answer = { action: 'decline' };
      } else if (command !== 'answer' || !input) {
        return pending([request]);
      } else if (draft) {
        try {
          answer = draft.answer(input);
          if (!answer) return draft.show(line);
        } catch (error) {
          return report(error);
        }
      } else {
        answer = /^\d+$/.test(input) && request.options[Number(input) - 1]?.optionId;
        if (!answer) return line('Use /pending to see valid choices.');
      }
      session.respond(request.id, answer).then(() => line('Answer sent.'), report);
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

export async function runChat(args, { embedded = false } = {}) {
  const { values } = parseArgs({
    args,
    options: {
      help: { type: 'boolean', short: 'h' },
      socket: { type: 'string' },
      session: { type: 'string' },
      agent: { type: 'string' },
      ...(embedded && {
        cwd: { type: 'string' },
        mux: { type: 'string' },
      }),
    },
  });
  if (values.help)
    return console.log(
      embedded
        ? 'npm run cli -- [--agent claude|codex|opencode|demo] [--cwd DIR] [--mux local|unix:NAME]'
        : 'Usage: codette chat [--socket NAME] [--agent NAME] [--session ID]\nJoin the host in this workspace or a named socket.\nWith several live sessions, choose one with --session.',
    );
  if (embedded && values.socket === undefined) values.mux ??= process.env.CODETTE_MUX ?? 'local';
  const connection = await openSession(values);
  try {
    await chat(connection, values);
  } finally {
    await connection.close();
  }
}

export function reportError(error) {
  console.error(clean(error.message));
  if (error.code === -32000) console.error('Check that the selected agent is logged in on the host.');
  process.exitCode = 1;
}
