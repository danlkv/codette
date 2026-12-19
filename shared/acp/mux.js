// SPDX-License-Identifier: Apache-2.0
import { agent, client, RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { SessionView, initialize, cancelled, formCancelled } from './session.js';
import { validForm } from './form.js';

// One account, workspace and adapter. The SDK correlates requests separately on
// each connection. Only subscriptions and user decisions cross connections.
export class AcpMultiplexer {
  #sessions = new Map();
  #devices = new Set();
  #formDevices = new WeakSet();
  #adapter;
  #cwd;
  #agentId;
  #limit;
  #creating = 0;
  #early = new Map();
  #earlyBytes = 0;

  constructor(target, { cwd, agentId, maxReplayBytes = 4 * 1024 * 1024 }) {
    if (!cwd) throw new Error('A trusted workspace is required');
    this.#cwd = cwd;
    this.#agentId = agentId;
    this.#limit = maxReplayBytes;
    this.#adapter = client()
      .onNotification('session/update', ({ params }) => this.#update(params))
      .onRequest('session/request_permission', (context) =>
        this.#ask('session/request_permission', context),
      )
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
    return init;
  }

  close() {
    return this.#adapter.close();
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
  device() {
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
          capabilities: { session: {} },
          ...(this.#agentId && { _meta: { 'codette/agentId': this.#agentId } }),
        };
      })
      .onRequest('session/list', () => ({
        sessions: Array.from(this.#sessions.keys(), (sessionId) => ({ sessionId, cwd: this.#cwd })),
      }))
      .onRequest('session/new', ({ params }) => {
        this.#checkWorkspace(params);
        return this.#create(device);
      })
      .onRequest('session/resume', ({ params }) => {
        this.#checkWorkspace(params);
        return this.#join(device, params);
      })
      .onRequest('session/prompt', ({ params }) => {
        attached(params.sessionId);
        return this.#adapter.agent.request('session/prompt', params);
      })
      .onRequest('session/set_config_option', ({ params }) => {
        attached(params.sessionId);
        return this.#adapter.agent.request('session/set_config_option', params);
      })
      .onRequest('session/close', ({ params }) => {
        this.#detach(attached(params.sessionId), device);
        return {};
      })
      .onNotification('session/cancel', ({ params }) => {
        const session = this.#sessions.get(params.sessionId);
        if (!session?.devices.has(device)) return;
        for (const question of session.pending) question.cancel();
        return this.#adapter.agent.notify('session/cancel', params);
      });
  }

  #checkWorkspace(params) {
    if (
      params.cwd !== this.#cwd ||
      params.mcpServers?.length ||
      params.additionalDirectories?.length ||
      params.systemPrompt
    ) {
      throw RequestError.invalidParams({}, 'Workspace configuration is fixed by the host');
    }
  }

  async #create(device) {
    this.#creating++;
    try {
      const result = await this.#adapter.agent.request('session/new', { cwd: this.#cwd });
      const id = result.sessionId;
      if (this.#sessions.has(id)) throw new Error('Agent reused an active session ID');
      const session = {
        devices: new Set(),
        pending: new Set(),
        view: new SessionView(),
        bytes: 0,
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
        this.#earlyBytes = 0;
      }
    }
  }

  #update(params) {
    const { sessionId, update } = params;
    const session = this.#sessions.get(sessionId);
    if (!session) {
      if (this.#creating) {
        this.#earlyBytes += new TextEncoder().encode(JSON.stringify(params)).length;
        if (this.#earlyBytes > this.#limit) {
          this.#adapter.close(new Error('Early update buffer exceeded'));
          return;
        }
        if (!this.#early.has(sessionId)) this.#early.set(sessionId, []);
        this.#early.get(sessionId).push(params);
      }
      return;
    }
    if (update.sessionUpdate === 'config_option_update') session.configOptions = update.configOptions;
    if (update.sessionUpdate === 'available_commands_update')
      session.availableCommands = update.availableCommands;
    const { view } = session;
    if (view.replayable) {
      session.bytes += new TextEncoder().encode(JSON.stringify(update)).length;
      if (session.bytes > this.#limit) view.replayable = false;
      else view.apply(update);
      if (!view.replayable) view.messages.clear();
    }
    if (update.sessionUpdate === 'state_update') view.state = update;
    for (const peer of session.devices) {
      peer.client.notify('session/update', params).catch(() => peer.close());
    }
  }

  async #join(device, { sessionId, replayFrom }) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new RequestError(-32002, 'Session is not live on this host');
    const { view, devices, pending } = session;
    if (devices.has(device) || (replayFrom && replayFrom.type !== 'start')) {
      throw RequestError.invalidParams({}, 'Expected a new attachment with an optional full replay');
    }
    if (replayFrom && !view.replayable) throw new RequestError(-32000, 'Full replay unavailable');

    // Queue the entire snapshot before yielding. SDK writes on this connection
    // stay ordered, so the next live update follows the snapshot exactly once.
    const send = (update) => device.client.notify('session/update', { sessionId, update });
    const writes = [];
    if (replayFrom) {
      for (const message of view.messages.values()) writes.push(send(message));
      writes.push(send({ sessionUpdate: 'replay_complete' }));
    }
    writes.push(send(view.state));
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
    const { promise, resolve } = Promise.withResolvers();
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
