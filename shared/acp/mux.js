// SPDX-License-Identifier: Apache-2.0
import { agent, client, RequestError } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { makeInlineFilePrompt, HTML_RENDER_PROMPT } from '../prompts.js';
import { initialize, cancelled, formCancelled } from './session.js';
import { validForm } from './form.js';

const EARLY_LIMIT = 1000;

// One adapter per account and agent. Each session owns its cwd.
// The SDK correlates requests separately on each connection.
export class AcpMultiplexer {
  #sessions = new Map();
  #devices = new Set();
  #formDevices = new WeakSet();
  #adapter;
  #cwd;
  #agentId;
  #capabilities;
  #opening = new Map();
  #creating = 0;
  #shared = new Map();
  // Updates the agent sends while a session is being created, before the
  // mux knows the session: a new session's first state and commands.
  #early = new Map();
  #earlyCount = 0;

  constructor(target, { cwd, agentId }) {
    if (!cwd) throw new Error('A trusted workspace is required');
    this.#cwd = cwd;
    this.#agentId = agentId;
    this.#adapter = client()
      .onNotification('session/update', ({ params }) => this.#update(params))
      .onRequest('session/request_permission', (context) => this.#ask('session/request_permission', context))
      .onRequest('elicitation/create', (context) => this.#ask('elicitation/create', context))
      .connect(target);
    this.#adapter.signal.addEventListener('abort', () => {
      for (const device of this.#devices) device.close();
      this.#sessions.clear();
    });
  }

  async start() {
    const init = await this.#adapter.agent.request('initialize', initialize);
    if (init.protocolVersion !== 2 || !init.capabilities?.session) {
      await this.close();
      throw new Error('Agent must support ACP v2 sessions');
    }
    this.#capabilities = init.capabilities.session;
    return init;
  }

  close() {
    return this.#adapter.close();
  }

  get signal() {
    return this.#adapter.signal;
  }

  cwdFor(id) {
    return this.#sessions.get(id)?.cwd;
  }

  *sessions() {
    for (const [id, { cwd, state, ts }] of this.#sessions) {
      yield {
        id,
        cwd,
        ts,
        agentId: this.#agentId,
        agentState: state.state === 'idle' ? 'idle' : 'running',
      };
    }
  }

  hasSession(id) {
    return this.#sessions.has(id);
  }

  // A standalone host can open a session before the first device subscribes.
  createSession() {
    return this.#create();
  }

  // A binding for one authenticated device. Connect a stream or use the
  // SDK's in-memory client.connect(binding) in integration tests.
  // configDefaults maps a config option ID to the value a new session starts
  // with when the device does not choose one.
  device({ allowed = (cwd) => cwd === this.#cwd, savedCwd = () => null, configDefaults = {} } = {}) {
    const directory = (params) => {
      const { cwd, sessionId } = params;
      const known = sessionId && (this.cwdFor(sessionId) ?? savedCwd(sessionId));
      if (
        (sessionId ? !known || known !== cwd : !allowed(cwd)) ||
        (this.hasSession(sessionId) && !allowed(cwd, sessionId)) ||
        params.mcpServers?.length ||
        params.additionalDirectories?.length ||
        params.systemPrompt
      )
        throw RequestError.invalidParams({}, 'Workspace or session unavailable');
      return cwd;
    };
    let device;
    const attached = (id) => {
      const session = this.#sessions.get(id);
      if (!session?.devices.has(device)) throw new RequestError(-32002, 'Session not attached');
      return session;
    };
    return agent()
      .onConnect((connection) => {
        if (device || this.#adapter.signal.aborted) throw new Error('Connection unavailable');
        device = connection;
        this.#devices.add(device);
        device.signal.addEventListener('abort', () => {
          this.#devices.delete(device);
          for (const session of this.#sessions.values()) this.#detach(session, device);
        });
      })
      .onRequest('initialize', ({ params }) => {
        if (params.capabilities?.elicitation?.form != null) this.#formDevices.add(device);
        else this.#formDevices.delete(device);
        return {
          ...initialize,
          capabilities: { session: this.#capabilities.options ? { options: {} } : {} },
          _meta: { 'codette/cwd': this.#cwd, ...(this.#agentId && { 'codette/agentId': this.#agentId }) },
        };
      })
      .onRequest('session/list', () => ({
        sessions: Array.from(this.#sessions, ([sessionId, { cwd }]) => ({ sessionId, cwd })).filter((s) =>
          allowed(s.cwd, s.sessionId),
        ),
      }))
      .onRequest('session/options', ({ params }) => {
        if (!this.#capabilities.options) return {};
        return this.#adapter.agent.request('session/options', {
          cwd: directory(params),
          sessionId: params.sessionId,
        });
      })
      .onRequest('session/new', ({ params }) => {
        const cwd = directory({ ...params, sessionId: undefined });
        const configOptions = [...(params.configOptions ?? [])];
        for (const [configId, value] of Object.entries(configDefaults))
          if (value && !configOptions.some((o) => o.configId === configId))
            configOptions.push({ configId, type: 'id', value });
        const request = { cwd, ...(configOptions.length && { configOptions }) };
        const prompts = [];
        if (params._meta?.['codette/inlineFiles']) prompts.push(makeInlineFilePrompt(cwd));
        if (params._meta?.['codette/htmlRender']) prompts.push(HTML_RENDER_PROMPT);
        if (prompts.length && this.#capabilities.systemPrompt)
          request.systemPrompt = { mode: 'append', content: [{ type: 'text', text: prompts.join('\n\n') }] };
        return params._meta?.['codette/shared']
          ? this.#share(device, request)
          : this.#create(device, request);
      })
      .onRequest('session/resume', async ({ params }) => {
        const cwd = directory(params);
        const { sessionId } = params;
        if (!this.hasSession(sessionId)) {
          if (!this.#opening.has(sessionId)) {
            this.#opening.set(
              sessionId,
              this.#create(null, { cwd, sessionId }).finally(() =>
                this.#opening.delete(sessionId),
              ),
            );
          }
          await this.#opening.get(sessionId);
        }
        return this.#join(device, params);
      })
      .onRequest('session/prompt', ({ params }) => {
        attached(params.sessionId);
        return this.#adapter.agent.request('session/prompt', params);
      })
      .onRequest('session/set_config_option', ({ params }) => {
        const session = attached(params.sessionId);
        const previous = session.configOptions;
        return this.#adapter.agent.request('session/set_config_option', params).then((result) => {
          if (previous === session.configOptions && result.configOptions)
            this.#update({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'config_option_update', configOptions: result.configOptions },
            });
          return result;
        });
      })
      .onRequest('session/close', async ({ params }) => {
        const { sessionId } = params;
        const session = attached(sessionId);
        if (!params._meta?.['codette/stop']) this.#detach(session, device);
        else {
          await this.#adapter.agent.request('session/close', { sessionId });
          for (const question of session.pending) question.cancel();
          this.#update({
            sessionId,
            update: { sessionUpdate: 'state_update', state: 'idle', _meta: { 'codette/stopped': true } },
          });
          this.#sessions.delete(sessionId);
        }
        return {};
      })
      .onNotification('session/cancel', ({ params }) => {
        const session = this.#sessions.get(params.sessionId);
        if (!session?.devices.has(device)) return;
        for (const question of session.pending) question.cancel();
        return this.#adapter.agent.notify('session/cancel', params);
      });
  }

  // Returns the live session, or creates the first one. Concurrent callers
  // get the same session. The caller joins an existing session separately.
  async #share(device, request) {
    const existing = (sessionId) => ({ sessionId, _meta: { 'codette/existing': true } });
    const first = [...this.#sessions.keys()].find((id) => this.cwdFor(id) === request.cwd);
    if (first) return existing(first);
    const { cwd } = request;
    if (this.#shared.has(cwd)) return existing((await this.#shared.get(cwd)).sessionId);
    this.#shared.set(cwd, this.#create(device, request));
    try {
      return await this.#shared.get(cwd);
    } finally {
      this.#shared.delete(cwd);
    }
  }

  async #create(device, request = { cwd: this.#cwd }) {
    this.#creating++;
    try {
      const result = await this.#adapter.agent.request(
        request.sessionId ? 'session/resume' : 'session/new',
        request,
      );
      const id = request.sessionId ?? result.sessionId;
      if (this.#sessions.has(id)) throw new Error('Agent reused an active session ID');
      // Some agents (OpenCode v2 preview) only expose settings once a
      // session exists and ignore configOptions on session/new. Apply host
      // defaults before a device can submit its first prompt.
      if (!request.sessionId && !this.#capabilities.options && request.configOptions?.length) {
        try {
          for (const option of request.configOptions) {
            const current = result.configOptions?.find(o => o.configId === option.configId);
            if (!current || current.currentValue === option.value) continue;
            const changed = await this.#adapter.agent.request('session/set_config_option', {
              sessionId: id, ...option,
            });
            if (changed.configOptions) result.configOptions = changed.configOptions;
          }
        } catch (error) {
          await this.#adapter.agent.request('session/close', { sessionId: id }).catch(() => {});
          throw error;
        }
      }
      const session = {
        cwd: request.cwd,
        ts: Date.now(),
        devices: new Set(),
        pending: new Set(),
        state: { sessionUpdate: 'state_update', state: 'idle' },
        configOptions: result.configOptions,
        availableCommands: result.availableCommands,
      };
      this.#sessions.set(id, session);
      if (device && !device.signal.aborted) session.devices.add(device);
      for (const event of this.#early.get(id) ?? []) this.#update(event);
      this.#early.delete(id);
      return result;
    } finally {
      if (--this.#creating === 0) {
        this.#early.clear();
        this.#earlyCount = 0;
      }
    }
  }

  #update(params) {
    const { sessionId, update } = params;
    const session = this.#sessions.get(sessionId);
    if (!session) {
      // Bounded: without a replay a new session sends only a few updates first.
      if (this.#creating && this.#earlyCount < EARLY_LIMIT) {
        if (!this.#early.has(sessionId)) this.#early.set(sessionId, []);
        this.#early.get(sessionId).push(params);
        this.#earlyCount++;
      }
      return;
    }
    if (update.sessionUpdate === 'usage_update') session.usage = { ...session.usage, ...update };
    if (update.sessionUpdate === 'config_option_update') session.configOptions = update.configOptions;
    if (update.sessionUpdate === 'available_commands_update')
      session.availableCommands = update.availableCommands;
    if (update.sessionUpdate === 'state_update') session.state = update;
    for (const peer of session.devices) {
      peer.client.notify('session/update', params).catch(() => peer.close());
    }
  }

  // Subscribes a device to a live session. It receives the current state,
  // open requests and every later update. Saved history provides earlier ones.
  async #join(device, { sessionId, replayFrom }) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new RequestError(-32002, 'Session is not live on this host');
    if (replayFrom) throw RequestError.invalidParams({}, 'Replay is not supported; read saved history');
    if (device.signal.aborted) throw new Error('Connection closed');
    const { devices, pending } = session;
    if (devices.has(device)) throw RequestError.invalidParams({}, 'Already attached');

    // Queue the state before yielding. SDK writes on this connection stay
    // ordered, so the next live update follows it.
    const send = (update) => device.client.notify('session/update', { sessionId, update });
    const writes = [];
    if (session.usage) writes.push(send(session.usage));
    writes.push(send(session.state));
    devices.add(device);
    try {
      await Promise.all(writes);
      for (const question of pending) question.offer(device);
      return { configOptions: session.configOptions, availableCommands: session.availableCommands };
    } catch (error) {
      this.#detach(session, device);
      throw error;
    }
  }

  #detach(session, device) {
    session.devices.delete(device);
    for (const question of session.pending) question.withdraw(device);
  }

  #ask(method, { params, signal }) {
    const form = method === 'elicitation/create';
    const cancellation = form ? formCancelled : cancelled;
    if (form && (params.mode !== 'form' || !params.sessionId)) return formCancelled;
    const session = this.#sessions.get(params.sessionId);
    if (!session || signal.aborted) return cancellation;
    const formDevices = this.#formDevices;
    const copies = new Map();
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    const cancel = () => question.finish(cancellation);
    const question = {
      cancel,
      offer(device) {
        if (form && !formDevices.has(device)) return;
        if (copies.has(device) || !session.devices.has(device)) return;
        const controller = new AbortController();
        copies.set(device, controller);
        device.client
          .request(method, params, {
            cancellationSignal: controller.signal,
            stopWaitingOnCancel: true,
          })
          .then(
            (response) => {
              if (copies.get(device) !== controller || device.signal.aborted) return;
              copies.delete(device);
              if (form) {
                if (response.action === 'decline') question.finish({ action: 'decline' });
                if (response.action === 'accept' && validForm(params.requestedSchema, response.content)) {
                  question.finish({ action: 'accept', content: response.content });
                }
                return;
              }
              const { outcome } = response;
              if (
                outcome.outcome === 'selected' &&
                params.options.some((o) => o.optionId === outcome.optionId)
              ) {
                question.finish({ outcome });
              }
            },
            () => {
              if (copies.get(device) === controller) copies.delete(device);
            },
          );
      },
      withdraw(device) {
        const controller = copies.get(device);
        copies.delete(device);
        controller?.abort();
      },
      finish(answer) {
        if (!session.pending.delete(question)) return;
        signal.removeEventListener('abort', cancel);
        for (const device of copies.keys()) question.withdraw(device);
        resolve(answer);
      },
    };
    session.pending.add(question);
    signal.addEventListener('abort', cancel, { once: true });
    for (const device of session.devices) question.offer(device);
    return promise;
  }
}
