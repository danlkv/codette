// SPDX-License-Identifier: Apache-2.0
import { client } from '@agentclientprotocol/sdk/experimental/v2';
import { SessionView, initialize, cancelled, formCancelled } from './session.js';
import { validForm } from './form.js';

function live(initial) {
  const listeners = new Set();
  let value = initial;
  return {
    get: () => value,
    subscribe(listener) {
      listeners.add(listener);
      listener(value);
      return () => listeners.delete(listener);
    },
    set(next) {
      value = next;
      for (const listener of listeners) listener(value);
    },
  };
}

export class CodetteClient {
  #connection;
  #sessions = new Map();
  #pending = new Map();
  #cwd;
  #nextRequest = 0;
  #joining = new Set();
  pending = live([]);
  sessions = live([]);

  constructor(target, { cwd, agentId }) {
    this.#cwd = cwd;
    this.agentId = agentId;
    this.#connection = client()
      .onNotification('session/update', ({ params }) => {
        this.#session(params.sessionId).update(params.update);
      })
      .onRequest('session/request_permission', (context) =>
        this.#ask('session/request_permission', context),
      )
      .onRequest('elicitation/create', (context) => this.#ask('elicitation/create', context))
      .connect(target);
    this.#connection.signal.addEventListener('abort', () => {
      for (const request of this.#pending.values()) request.cancel();
      for (const session of this.#sessions.values()) session.state.set('disconnected');
      this.#sessions.clear();
    });
  }

  async start() {
    const result = await this.#connection.agent.request('initialize', initialize);
    if (result.protocolVersion !== 2 || !result.capabilities?.session) {
      this.disconnect();
      throw new Error('Expected ACP v2 session support');
    }
    this.agentId ??= result._meta?.['codette/agentId'];
    return this;
  }

  async refresh() {
    const { sessions } = await this.#connection.agent.request('session/list', { cwd: this.#cwd });
    this.sessions.set(sessions.map((s) => ({ ...s, agentId: this.agentId })));
    return this.sessions.get();
  }

  async create() {
    const { sessionId } = await this.#connection.agent.request('session/new', { cwd: this.#cwd });
    return this.#session(sessionId).handle;
  }

  async attach(sessionId, { cwd = this.#cwd } = {}) {
    if (this.#sessions.has(sessionId) || this.#joining.has(sessionId)) throw new Error('Already attached');
    this.#joining.add(sessionId);
    try {
      await this.#connection.agent.request('session/resume', {
        cwd,
        sessionId,
        replayFrom: { type: 'start' },
      });
      const session = this.#session(sessionId);
      if (!session.replayed) throw new Error('Incomplete history replay');
      return session.handle;
    } catch (error) {
      this.#sessions.delete(sessionId);
      throw error;
    } finally {
      this.#joining.delete(sessionId);
    }
  }

  disconnect() {
    this.#connection.close();
  }

  #session(id) {
    if (this.#sessions.has(id)) return this.#sessions.get(id);
    const view = new SessionView();
    const state = live('idle');
    const notice = live(null);
    const transcript = live([]);
    const agent = this.#connection.agent;
    const active = () => {
      if (this.#sessions.get(id) !== session) throw new Error('Session detached');
    };
    const session = {
      state,
      replayed: false,
      update(update) {
        if (update.sessionUpdate === 'replay_complete') session.replayed = true;
        view.apply(update);
        if (update.sessionUpdate === 'notice')
          notice.set([update.title, update.description].filter(Boolean).join(' '));
        if (update.sessionUpdate === 'state_update' && update.stopReason === 'error') {
          notice.set(update.error?.message ?? 'The agent stopped with an error.');
        }
        if (update.sessionUpdate === 'state_update') state.set(update.state);
        if (update.messageId != null || update.toolCallId != null)
          transcript.set(Array.from(view.messages.values()));
      },
      handle: {
        id,
        agentId: this.agentId,
        state,
        transcript,
        notice,
        async prompt(text) {
          active();
          return agent.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text }] });
        },
        async cancel() {
          active();
          await agent.notify('session/cancel', { sessionId: id });
        },
        respond: async (requestId, answer) => {
          active();
          const request = this.#pending.get(requestId);
          if (!request || request.sessionId !== id) throw new Error('Request is no longer pending');
          if (request.form) {
            if (answer?.action === 'decline') return request.finish({ action: 'decline' });
            if (answer?.action !== 'accept' || !validForm(request.requestedSchema, answer.content))
              throw new Error('Invalid form answer');
            return request.finish({ action: 'accept', content: answer.content });
          }
          const optionId = answer;
          if (!request.options.some((o) => o.optionId === optionId)) throw new Error('Unknown option');
          request.finish({ outcome: { outcome: 'selected', optionId } });
        },
        detach: async () => {
          active();
          await agent.request('session/close', { sessionId: id });
          this.#sessions.delete(id);
          state.set('detached');
        },
      },
    };
    this.#sessions.set(id, session);
    return session;
  }

  #ask(method, { params, signal }) {
    const form = method === 'elicitation/create';
    const cancellation = form ? formCancelled : cancelled;
    if (form && (params.mode !== 'form' || !params.sessionId)) return formCancelled;
    if (signal.aborted) return cancellation;
    const id = ++this.#nextRequest;
    const { promise, resolve } = Promise.withResolvers();
    const publish = () => this.pending.set(Array.from(this.#pending.values(), (p) => p.public));
    const cancel = () => finish(cancellation);
    const finish = (outcome) => {
      if (!this.#pending.delete(id)) return;
      signal.removeEventListener('abort', cancel);
      resolve(outcome);
      publish();
    };
    this.#pending.set(id, { ...params, form, public: { ...params, id, method }, finish, cancel });
    signal.addEventListener('abort', cancel, { once: true });
    publish();
    return promise;
  }
}
