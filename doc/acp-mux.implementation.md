# Implementing the ACP multiplexer

The [session specification](acp-mux.spec.md) defines what users and clients can rely on. These notes describe how to get there from master at `2d56e52`. The baseline is the [existing protocol](protocol.spec.md). The prototype targets [ACP v2 Preview](https://agentclientprotocol.com/announcements/acp-v2-preview).

## Running the prototype

From the repository root, run `npm ci` and `npm run test:acp`. This uses the ACP SDK's in-memory connections, two headless Codette clients and a scripted agent. No credentials or network are needed after installation.

- **Terminal handoff.** Run `npm ci --prefix host` and `npm run test:cli` on Unix. The tests start a host with the offline demo agent and join through named and automatic sockets. They check that a question survives the last terminal leaving. The relay integration test in `npm run test:unit` also joins a named socket while the host is connected to the relay.
- **Real adapter checks.** Run `npm ci --prefix adapters` and `npm run test:adapters`. The separate lockfile keeps agent binaries out of the ordinary test install. Each test uses a temporary home and workspace without account credentials. Two simultaneous chats open one Claude session. A third rejoins it after both exit. Codex requires authentication to list sessions. These checks do not submit prompts to a model.
- **Local web.** Run `npm ci --prefix client` and `npm run test:web` with Playwright Chromium installed. This builds the app, checks HTTP authorization, history paging, Git, path restrictions and cache revalidation, then exercises WebSocket and terminal handoff. Chromium opens saved history, previews a file and negotiates ACP on the local socket.
- **Encrypted relay.** Install the server with `npm ci --prefix server` and run `npm run test:relay`. The [headless tests](../tests/acp/relay.integration.js) enroll two hosts, sign in, check session isolation and verify encrypted HTTP reads, Git and cache validators. The [browser test](../tests/acp/relay.browser.js) restarts the relay with a permission pending on two remote browsers, a local browser and a terminal. It also opens the regular dashboard.
- **End-to-end handoff.** With the server, host, client, adapters and Playwright Chromium installed, run `npm run test:handoff` on Unix. The [handoff tests](../tests/acp/handoff.browser.js) start the actual host and CLI in a temporary home. A loopback server scripts model responses. The Claude adapter and SDK ask the question, request permission and edit a file. Chromium checks the file before and after approval, including the unchanged file’s HTTP `304`. After reload the browser continues the same conversation and a fresh terminal rejoins it. The same scenario runs through the encrypted relay, where a second browser approves the edit. A separate test drops the browser connection and refuses one of two session joins. Neither test uses account credentials or a hosted model.
- **Browser check.** Run `npm ci --prefix client`, install Playwright Chromium if needed, then run `npm run test:agent-picker`. A scripted host advertises Claude and Codex. The test checks the selection sent with the first prompt and the agent labels. The ACP host advertises Claude and Codex, plus OpenCode when the preview launcher is installed.

The host starts one adapter per agent on demand. The first ACP `initialize` carries the agent ID inside the encrypted channel. Each session has its own working directory. The [host](../host/local.js) adds live entries to the saved session list, and [the browser](../client/src/acp/chats.js) uses that list for the sidebar and reconnects. The terminal discovers live sessions through ACP.

The browser uses `session/options` for the [selector](../client/src/lib/SessionOptions.svelte). It sends initial values with `session/new` and later changes with `session/set_config_option`. The mux caches configuration, available commands and usage for joining devices. The pinned SDK exports the options methods through its experimental v2 unstable entry point.

Run `npm run test:handoff` to check both adapters with isolated homes and loopback model endpoints. The tests check the model received by each endpoint, multi-device updates, continuing a stopped Claude conversation, renaming and deletion. The saved history reader covers Claude project files, Codex threads and the optional OpenCode SQLite database. The dashboard covers Claude project files.

For [OpenCode](../README.md#opencode-acp-v2-preview), set `CODETTE_OPENCODE_BIN` to the installed launcher before running the handoff tests. The preview returns its choices on session creation. The mux applies outstanding defaults with `session/set_config_option` before the first prompt. The [history reader](../host/opencode-history.js) queries the pinned fork's `session_v2` and `session_message` tables in read-only mode. One row counts as one paging position, even if it contains multiple tools. Message and tool IDs match the live stream. Verify the schema and IDs when updating the fork.

The relay defaults to ACP and requires host encryption and browser account keys. The older Claude-only client is still reachable with `?acp=0`.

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

[The web module](../web/index.js) serves the Svelte build and accepts authenticated HTTP and WebSocket requests. [The local host](../host/local.js) supplies its dependencies. Run `./host/index.js --local --web --agent demo --port 0` after building the client. The browser view shows saved text, files and Git data. Terminal and WebSocket clients share the selected agent. Either client can connect first.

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
- `history.list(identity)` returns the session list. `history.page(params, identity)` reads one page. [The history reader](../host/history.js) limits private links to the launch directory and its descendants. The relay uses the existing account list.
- [Workspace handlers](../host/workspace.js) receive request parameters and identity. Local HTTP resolves `workspace` to the host root for reads before any session exists. The host also accepts live session IDs and saved conversation IDs in that root. Git reads require a repository rooted there. The production host invokes the same services over RPC with its own access policy.

### Remote channels

The [relay](../server/src/acp-web.js) mounts `serveCodette({ server, ... })` on its existing HTTP server. Express keeps enrollment, login, host authentication, rate limits and the original browser routes. The ACP tab requests the same HTTP URLs with `X-Codette-Protocol: acp`. The relay verifies the bearer token, calls `get_sessions` for a fresh list and reuses the existing host RPCs for history, files and Git. File and directory paths travel as `enc_path`. The server computes validators over the encrypted response after the host has checked access. A host advertises `acp: true` with its public key only when encryption is enabled.

The browser offers `acp` and `codette.<chat JWT>` on `/ws`. The relay verifies the host-issued token before upgrading and selects only `acp`. The [channel router](../server/src/relay-channels.js) assigns a fresh ID within that host connection. It sends `acp_open`, forwards opaque text in `acp_data` in both directions and retires the ID on `acp_close`. A browser supplies only the frame body. Host disconnect or takeover closes every channel on that connection.

The [host and browser](../shared/acp/encrypted-stream.js) each send a fresh random greeting, then exchange an encrypted readiness message before the host starts the adapter. AES-GCM authenticates the greeting pair, direction and frame number as additional data. Each subsequent encrypted body contains one ACP message. Reconnect uses new greetings and resumes the joined sessions. The local listener and terminal keep their existing mux attachments.

### History handoff

Saved history and live updates share entry IDs (see [saved history and live sessions](acp-mux.spec.md#saved-history-and-live-sessions)). The [history parser](../client/src/lib/parser.js) keeps each saved message's live ID, and [`mergeById`](../client/src/acp/transcript.js) combines both sources (see the [session history plan](session-history.plan.md)). Paging uses positions in the saved file. These positions never refer to the live stream.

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

`Live<T>` supports synchronous reads and subscriptions. Prompt acceptance and turn completion are distinct. Transcript and state updates continue regardless of which device submitted work. A response sent by a device is provisional until confirmed by host state. Keep reducer indexes and RPC IDs private. Keep pending requests for all attached sessions, including background tabs. Discovery of requests in *unattached* sessions needs a host summary or a negotiated extension if ACP listing proves insufficient.

## Routing state

Start with two Codette clients supporting the same pinned ACP v2 profile. Negotiate each device independently. Advertise only features the mux and adapter can actually deliver. The host chooses a stable adapter capability set before devices join. A phone cannot renegotiate the shared connection. Reject incompatible clients explicitly. Do not advertise filesystem, terminal or other client callbacks without an owner and a routing policy. Never broadcast a request with side effects to multiple executors.

Buffer early updates until the mux knows which device created the session. Serialize concurrent joins to the same session. Track four kinds of routing state.

- **Connections** carry a unique connection generation, principal, negotiated profile and outbound queue. A reconnect creates a fresh generation.
- **Subscriptions** associate a host-scoped session with its devices. Session IDs and tool IDs retain their agent meaning.
- **In-flight calls** map adapter RPC IDs back to the originating connection generation and caller ID. Preserve string and numeric IDs. A and B can both send ID 7. Replies to 101 and 102 must still reach the right devices in either order. Retire mappings on completion or failure.
- **Pending decisions** associate an adapter request with its session, offered options and per-device request IDs. Scope IDs by direction and connection generation. Multiple simultaneous requests are valid.

On detach, retire that device's routes and outstanding copies. Continue consuming any outstanding agent replies needed to maintain shared state. Never deliver a late reply to a reused channel. Bound each device's queue and detach a slow reader for resynchronization instead of blocking every other reader. Do not automatically repeat a prompt whose acceptance is unknown.

The [routing tests](../server/src/relay-channels.test.js) check late replies, host isolation and slow readers.

A JSON-RPC response has no response of its own. If clients need the exact winning choice, publish a negotiated [Codette extension](https://agentclientprotocol.com/protocol/v2/extensibility) keyed by a stable decision ID. A device that only knows the request closed must leave its outcome unknown.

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

1. Verify [initialization](https://agentclientprotocol.com/protocol/v2/initialization), joining a live session, [permission handling](https://agentclientprotocol.com/protocol/v2/tool-calls) and [request cancellation](https://agentclientprotocol.com/protocol/v2/cancellation) against the pinned adapter. Check discovery and restoration of sessions created outside Codette.
2. Build the standalone mux and two-client in-memory fixture. Verify refusal of unsupported capabilities and handling of pending requests after a disconnect.
3. Connect Svelte to the headless client through the host’s `serveCodette()` listener. Exercise local browser and terminal handoff, saved history and HTTP caching without a relay.
4. Mount the same web module on the relay. Add per-device channel routing and repeat the scenarios through authenticated, encrypted connections. Exercise both listeners on one host. Keep the existing browser path available until the live-agent and browser cases pass.

Defer a generic RPC framework, multi-provider orchestration, a browser implementation of the Claude SDK and arbitrary third-party client support. The first milestone is a reproducible two-device handoff.
