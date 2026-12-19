# Implementing the ACP multiplexer

The [session specification](acp-mux.spec.md) defines what users and clients can rely on. These notes describe how to get there from master at `2d56e52`. The baseline is the [existing protocol](protocol.spec.md). The prototype targets [ACP v2 Preview](https://agentclientprotocol.com/announcements/acp-v2-preview).

## Running the prototype

From the repository root, run `npm ci` and `npm run test:acp`. This uses the ACP SDK's in-memory connections, two headless Codette clients and a scripted agent. No credentials or network are needed after installation.

- **Terminal handoff.** Run `npm ci --prefix host` and `npm run test:cli` on Unix. The tests start a host with the offline demo agent and join through named and automatic sockets. They check that a question survives the last terminal leaving. The relay integration test in `npm run test:unit` also joins a named socket while the host is connected to the relay.
- **Real adapter checks.** Run `npm ci --prefix adapters` and `npm run test:adapters`. The separate lockfile keeps agent binaries out of the ordinary test install. Each test uses a temporary home and workspace without account credentials. Two simultaneous chats open one Claude session. A third rejoins it after both exit. Codex requires authentication to list sessions. These checks do not submit prompts to a model.
- **Local web.** Run `npm ci --prefix client` and `npm run test:web` with Playwright Chromium installed. This builds the app, checks HTTP authorization, history paging, Git, path restrictions and cache revalidation, then exercises WebSocket and terminal handoff. Chromium opens saved history, previews a file and negotiates ACP on the local socket.
- **Browser check.** Run `npm ci --prefix client`, install Playwright Chromium if needed, then run `npm run test:agent-picker`. A scripted host advertises Claude and Codex. The test checks the selection sent with the first prompt and the agent labels. The production host advertises only Claude.

The prototype uses one workspace per mux. The adapter handles ACP over stdio. The mux uses the SDK for per-connection request IDs and cancellation. The mux lists sessions created during its lifetime. A joining client gets a snapshot of messages, tool calls and foreground state. The mux refuses a full replay when it encounters unsupported updates or exceeds its replay budget. Stopping the host ends the session. The host can serve a local socket and the production relay at the same time. Relay browser sessions still use the original host backend. The relay does not yet carry ACP channels.

### Claude questions

The headless client and the mux each send `capabilities.elicitation.form: {}` in their ACP `initialize` request. The Claude adapter disables `AskUserQuestion` when the mux omits this capability. When enabled, the adapter turns a tool call into a session-scoped `elicitation/create` request. The mux forwards it to attached devices that support forms. The CLI collects a complete answer before submitting it. The prototype cancels requests without a session and does not advertise URL support.

## Migration

| Today | Proposed |
|---|---|
| [ChatLayout](../client/src/lib/ChatLayout.svelte) connects, parses Claude lines, reconciles history and handles prompts for the selected chat. | The UI observes a headless Codette client. Changing the visible chat leaves other pending requests intact. |
| [Host session code](../host/session.js) spawns Claude or calls its SDK directly. | The host starts an ACP adapter. The adapter owns Claude-specific calls and message translation. |
| [Relay](../server/src/index.js) broadcasts selected event types and forwards browser messages over a shared host socket. | The relay routes opaque, individually addressable channels. The mux decides which devices receive each ACP message. |
| [HTTP workspace reads](../client/src/utils/api.js) and history requests go through the relay to host RPC. | `serveCodette()` exposes the same HTTP routes on the host and relay. Saved history stays available over HTTP. ACP synchronizes live conversations. |

### Serving the browser

[The web module](../web/index.js) serves the Svelte build and accepts authenticated HTTP and WebSocket requests. [The local host](../host/local.js) supplies its dependencies. Run `./host/index.js --local --web --agent demo --port 0` after building the client. The browser view shows saved text, files and Git data. Live terminal and WebSocket clients share a lazy workspace runtime. Either client can connect first.

```js
import { serveCodette } from './web/index.js'

const web = await serveCodette({
  hostname: '127.0.0.1', port: 0, local: true,
  authenticate, connectAgent, history, workspace,
})
// web.address.port is the bound port.
await web.close()
```

- `authenticate(request)` returns the caller’s identity or a falsy value. The local listener checks the host and origin. HTTP data requests use a bearer token. Browsers open `/ws` with the protocols `['acp', 'codette.' + token]`. The server selects only `acp`.
- `connectAgent(identity, socket)` receives a fresh WebSocket per device. [The ACP stream](../shared/acp/websocket.js) carries one JSON-RPC message per text frame. Closing the web listener leaves the caller’s runtime intact.
- `history.list(identity)` returns the archive index. `history.page(params, identity)` reads one page. [The archive](../host/history.js) matches the recorded working directory to the local workspace.
- [Workspace handlers](../host/workspace.js) receive request parameters and identity. Local HTTP resolves `workspace` to the host root for reads before any session exists. The host also accepts live session IDs and saved conversation IDs in that root. Git reads require a repository rooted there. The production host invokes the same services over RPC with its own access policy.

The relay still owns its Express routes and browser transport. When it adopts `serveCodette()`, keep enrollment and host registration in the relay and provide per-device channels and host RPCs instead of direct service calls.

### History handoff

[The history reader](../client/src/utils/api.js) uses `offset` and `limit`. The host counts source lines before filtering them. The pinned ACP SDK supports replay from the start of retained history. A line number cannot identify the same point in that replay.

First implement [the separate views](acp-mux.spec.md#saved-history-and-live-sessions). Keep the saved page visible while the client builds the ACP transcript, then replace it after replay and state synchronization. Discard responses for an earlier view. Combine older pages with live replay only when the host can prove continuity, for example with stable entry IDs and a shared transcript revision. Test delayed pages, overlapping messages and a rewritten history file.

## Client API sketch

The same headless client runs in a browser, a CLI and integration tests. It takes an established logical ACP connection and a separate workspace interface. A connection factory lets it replace a broken channel. These are illustrative interfaces, not a new SDK specification.

```ts
interface CodetteClient {
  sessions: Live<readonly SessionSummary[]>
  pending: Live<readonly PendingRequest[]>
  create(options: SessionOptions): Promise<Session>
  attach(id: SessionId): Promise<Session>
  disconnect(): Promise<void>
}

interface Session {
  id: SessionId
  state: Live<SessionState>
  transcript: Live<readonly TranscriptItem[]>
  prompt(text: string): Promise<void>
  respond(request: RequestId, option: OptionId): Promise<void>
  cancel(): Promise<void>
  detach(): Promise<void>
}
```

`Live<T>` supports synchronous reads and subscriptions. Prompt acceptance and turn completion are distinct. Transcript and state updates continue regardless of which device submitted work. A response sent by a device is provisional until confirmed by host state. Keep reducer indexes, replay cursors and RPC IDs private. Keep pending requests for all attached sessions, including background tabs. Discovery of requests in *unattached* sessions needs a host summary or a negotiated extension if ACP listing proves insufficient.

## Routing state

Start with two Codette clients supporting the same pinned ACP v2 profile. Negotiate each device independently. Advertise only features the mux and adapter can actually deliver. The host chooses a stable adapter capability set before devices join. A phone cannot renegotiate the shared connection. Reject incompatible clients explicitly. Do not advertise filesystem, terminal or other client callbacks without an owner and a routing policy. Never broadcast a request with side effects to multiple executors.

Buffer early updates until the mux knows which device created the session. Serialize concurrent joins to the same session and bound the buffer used during replay. Track four kinds of routing state.

- **Connections** carry a unique connection generation, principal, negotiated profile and outbound queue. A reconnect creates a fresh generation.
- **Subscriptions** associate a host-scoped session with live or catching-up devices. Session IDs and tool IDs retain their agent meaning.
- **In-flight calls** map adapter RPC IDs back to the originating connection generation and caller ID. Preserve string and numeric IDs. A and B can both send ID 7. Replies to 101 and 102 must still reach the right devices in either order. Retire mappings on completion or failure.
- **Pending decisions** associate an adapter request with its session, offered options and per-device request IDs. Scope IDs by direction and connection generation. Multiple simultaneous requests are valid.

On detach, retire that device's routes and outstanding copies. Continue consuming any outstanding agent replies needed to maintain shared state. Never deliver a late reply to a reused channel. Bound each device's queue and detach a slow reader for resynchronization instead of blocking every other reader. Do not automatically repeat a prompt whose acceptance is unknown.

On the relay, add open, data and close messages for each channel on the shared host socket. Bind each channel to its authenticated host and device. Use a new identifier after reconnect. Test that old replies cannot reach the new channel.

A JSON-RPC response has no response of its own. If clients need the exact winning choice, publish a negotiated [Codette extension](https://agentclientprotocol.com/protocol/v2/extensibility) keyed by a stable decision ID. A device that only knows the request closed must leave its outcome unknown.

## Choosing a replay strategy

The first prototype should test adapter-assisted replay on a live session. ACP v2 [session setup](https://agentclientprotocol.com/protocol/v2/session-setup) allows resuming an active session, but this replaces its workspace roots and MCP servers. The host must preserve its trusted setup. Never apply a joining device's replacement configuration to an existing session.

```mermaid
sequenceDiagram
    participant A as Existing device
    participant M as Shared mux
    participant C as Claude ACP
    participant B as Joining device
    B->>M: Attach S with history
    M->>C: Resume S with original setup and replayFrom
    C-->>M: History for S
    M-->>B: History for S only
    C-->>M: replay_complete
    M-->>B: replay_complete
    C-->>M: Current state and resume result
    M-->>B: Current state and resume result
    M->>B: Reissue still-pending permissions
    C-->>M: Next live update for S
    M-->>A: Live update
    M-->>B: Live update
```

This diagram assumes the mux can identify the replay boundary. Sending a resume request alone does **not** establish it. An in-flight live update can arrive before the adapter receives the request. Test this ordering explicitly. Existing observers must see every live update once and no duplicated history. Preserve the adapter's order, including updates before the resume result. A requested replay ends at `replay_complete`, even for an empty history. Without a replay request there is no marker. A truncated replay requires a fresh sync.

If the adapter cannot isolate replay, have the host retain history from session creation or restore. When a device joins, record the last update in that history. Queue subsequent updates for that device. Replay history through the recorded update, synchronize state and deliver queued updates in order. Keep permission requests separate from historical messages. Bound retention and fail a join explicitly when the required prefix is unavailable. Reconstructing valid replay from live deltas requires ACP-specific work. Do not ship a raw frame log as a complete history.

## Running the acceptance cases

The [testing strategy and acceptance cases](acp-mux.spec.md#testing-strategy) define the required coverage.

### Reusable scenario

The fixture supplies an isolated workspace and agent, two clients, bounded event waits and cleanup. Keep transport branches out of scenario code. This example uses a scripted agent. A real-agent run must observe a genuine permission request, never inject a fake one.

```ts
for (const setup of [inMemory, localWeb, localRelay, encryptedRelay]) {
  test(setup.name + " / handoff", async t => {
    const { laptop, phone, agent, cwd } = await setup(t)
    const s = await laptop.create({ cwd })
    await s.prompt("Run the tests")
    const ask = agent.askPermission(s.id)
    await untilPending(laptop, s.id)
    await laptop.disconnect()

    const same = await phone.attach(s.id)
    const request = await untilPending(phone, s.id)
    await same.respond(request.id, request.allowOnce)
    await ask.expectOneSelection(request.allowOnce)
    await untilNoPending(phone, s.id)
  })
}
```

Repeat the shared scenarios with each scripted fixture. Retain the [Playwright suite](../tests/playwright.config.js) and existing login, enrollment and command coverage. Include scripted browser runs for reproducible UI regressions.

Use explicit barriers and event deadlines instead of sleeps. Assert against public client state and recorded agent traffic. Record redacted channel, session and request IDs on failure. Tear down processes, sockets, temporary workspaces and browser contexts on both success and failure. Pin the adapter version and record negotiated capabilities. Report missing credentials or unavailable real-agent runs as skipped, never as evidence of parity. Keep live runs isolated from personal sessions and limit tool permissions to the test workspace.

## Implementation sequence and decision points

1. Verify [initialization](https://agentclientprotocol.com/protocol/v2/initialization), live replay, [permission handling](https://agentclientprotocol.com/protocol/v2/tool-calls) and [request cancellation](https://agentclientprotocol.com/protocol/v2/cancellation) against the pinned adapter. Check discovery and restoration of sessions created outside Codette.
2. Build the standalone mux and two-client in-memory fixture. Decide the replay strategy from M6. Verify refusal of unsupported capabilities and handling of pending requests after a disconnect.
3. Connect Svelte to the headless client through the host’s `serveCodette()` listener. Exercise local browser and terminal handoff, saved history and HTTP caching without a relay.
4. Mount the same web module on the relay. Add per-device channel routing and repeat the scenarios through authenticated, encrypted connections. Exercise both listeners on one host. Keep the existing browser path available until the live-agent and browser cases pass.

Defer a generic RPC framework, multi-provider orchestration, a browser implementation of the Claude SDK and arbitrary third-party client support. The first milestone is a reproducible two-device handoff.
