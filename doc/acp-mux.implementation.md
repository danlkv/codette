# Implementing the ACP multiplexer

The [session specification](acp-mux.spec.md) defines what users and clients can rely on. These notes describe how to get there from master at `2d56e52`. The baseline is the [existing protocol](protocol.spec.md). The prototype targets [ACP v2 Preview](https://agentclientprotocol.com/announcements/acp-v2-preview).

## Migration

| Today | Proposed |
|---|---|
| [ChatLayout](../client/src/lib/ChatLayout.svelte) connects, parses Claude lines, reconciles history and handles prompts for the selected chat. | The UI observes a headless Codette client. Changing the visible chat leaves other pending requests intact. |
| [Host session code](../host/session.js) spawns Claude or calls its SDK directly. | The host starts an ACP adapter. The adapter owns Claude-specific calls and message translation. |
| [Relay](../server/src/index.js) broadcasts selected event types and forwards browser messages over a shared host socket. | The relay routes opaque, individually addressable channels. The mux decides which devices receive each ACP message. |
| [HTTP workspace reads](../client/src/utils/api.js) and history requests go through the relay to host RPC. | Keep workspace HTTP. Move active conversation synchronization to ACP once history and replay parity are demonstrated. |

Keep HTTP history available while moving each view to ACP. Use one history source per view. Appending both sources would duplicate messages.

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

Start with two Codette clients supporting the same pinned ACP v2 profile. Negotiate each device independently. Advertise only features the mux and adapter can actually deliver. The host chooses a stable adapter capability set before devices join. A phone cannot renegotiate the shared connection. Reject incompatible clients explicitly. Do not advertise filesystem, terminal, elicitation or other client callbacks without an owner and a routing policy. Never broadcast a request with side effects to multiple executors.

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

## Testing strategy

**Run the same scenario with two real Codette clients.** The fixture selects the transport. The scenario uses the same client API in every run. Separate end-to-end tests exercise the browser and the real Claude adapter.

```mermaid
flowchart TB
    Test["Permission handoff scenario"] --> A["Codette client A"]
    Test --> B["Codette client B"]
    A --> F{"One fixture per run"}
    B --> F
    F --> D["In-memory channels"]
    F --> R["Local relay · WS + HTTP"]
    F --> E["Authenticated relay · E2EE"]
    D --> M["Same host mux"]
    R --> M
    E --> M
    M --> S["Scripted ACP agent"]
    M --> C["Real Claude ACP adapter"]
```

| Level | Real components | Primary assertion |
|---|---|---|
| Mux unit | Mux, fake peers on both sides | Exact routing, ordering and cleanup under controlled interleavings |
| Client integration | Two headless clients, mux, in-memory channels, scripted agent | Observable state and decisions converge without sockets or Claude |
| Relay integration | Same clients and mux, real local server, WS and HTTP, scripted agent | Per-device delivery, disconnects, paths and caching |
| Encrypted integration | Same fixture with enrollment, authentication and E2EE | No cross-channel delivery, no plaintext ACP content, encrypted file revalidation |
| Adapter integration | Two clients, mux and pinned Claude ACP over local stdio | Negotiation, live resume, permission and history behavior without a relay |
| Full E2E | Headless clients, production relay, E2EE, host and real Claude ACP | Actual remote session continuity |
| Browser E2E | Two isolated Playwright contexts, Svelte, production stack and real Claude ACP | User-visible handoff, reload, permission dismissal and files |

### Reusable scenario

The fixture supplies an isolated workspace and agent, two clients, bounded event waits and cleanup. Keep transport branches out of scenario code. This example uses a scripted agent. A real-agent run must observe a genuine permission request, never inject a fake one.

```ts
for (const setup of [inMemory, localRelay, encryptedRelay]) {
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

### Acceptance cases

| ID | Exercise | Pass condition |
|---|---|---|
| M1 | Two clients initialize and send the same RPC ID. Return replies in reverse order. | One adapter connection, correct replies, no leaked mappings. |
| M2 | A prompts in S, B joins mid-stream, another session T is active. | Matching ordered transcript for S, no duplicated chunks, no traffic from T without a subscription. |
| M3 | Disconnect A before B joins an outstanding permission. | B can answer without the original caller. Reconnected A sees no stale prompt. |
| M4 | Deliver opposite selections in both orders, then repeat with cancellation first. | At most one explicit decision reaches the adapter. Cancellation first authorizes nothing. |
| M5 | Close one attachment, then all devices during generation. | No implicit cancel or close. Reattach to the same live session. |
| M6 | Race a live chunk with resume, interrupt replay, test empty history and change the joiner's roots. | No silent gaps, false completion or changed workspace. Other subscribers remain correct. |
| M7 | Stall a reader, reconnect with reused IDs, restart relay, then terminate the adapter separately. | Healthy clients progress, stale replies are ignored, adapter loss is surfaced. |
| R1 | Route simultaneous replies and session updates over one host socket with two channels and an unrelated account. | Replies reach only the caller. Updates reach only authorized subscribers. |
| R2 | Fetch a nested path containing spaces and Unicode, repeat with a validator, edit and fetch again. | Same bytes revalidate, edits are visible, encrypted paths stay opaque. Directory and Git reads still work. |
| E1 | Start from the laptop browser, approve on the phone, reload both and inspect a changed file. | Both show the same completed work, no duplicate permission and current file contents. |

Run M1–M7 with controlled peers where fault injection is required. Repeat all observable scenarios across the three scripted client fixtures. Run R1–R2 through real servers. Exercise M2–M5 and E1 with real Claude before switching the default. Retain the [Playwright suite](../tests/playwright.config.js) and existing login, enrollment and command coverage. Include scripted browser runs for reproducible UI regressions.

Use explicit barriers and event deadlines instead of sleeps. Assert against public client state and recorded agent traffic. Record redacted channel, session and request IDs on failure. Tear down processes, sockets, temporary workspaces and browser contexts on both success and failure. Pin the adapter version and record negotiated capabilities. Report missing credentials or unavailable real-agent runs as skipped, never as evidence of parity. Keep live runs isolated from personal sessions and limit tool permissions to the test workspace.

## Implementation sequence and decision points

1. Verify [initialization](https://agentclientprotocol.com/protocol/v2/initialization), live replay, [permission handling](https://agentclientprotocol.com/protocol/v2/tool-calls) and [request cancellation](https://agentclientprotocol.com/protocol/v2/cancellation) against the pinned adapter. Check discovery and restoration of sessions created outside Codette.
2. Build the standalone mux and two-client in-memory fixture. Decide the replay strategy from M6. Verify refusal of unsupported capabilities and handling of pending requests after a disconnect.
3. Add relay channel routing and the HTTP regression cases. Reuse the same client scenarios through authenticated, encrypted connections.
4. Connect Svelte and the CLI to the headless client. Keep the current path available until live-agent and browser acceptance passes, including history, model settings, tools and workspace access.

Defer a generic RPC framework, multi-provider orchestration, a browser implementation of the Claude SDK and arbitrary third-party client support. The first milestone is a reproducible two-device handoff.
