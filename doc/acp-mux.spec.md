# Sharing an ACP session across Codette devices

**Status** — Proposed design, based on master at `2d56e52`. The [current protocol](protocol.spec.md) remains in use. The examples target [Agent Client Protocol (ACP) v2 Preview](https://agentclientprotocol.com/announcements/acp-v2-preview).

A laptop starts a turn. Claude asks to run a command. The laptop goes offline. The user opens Codette on a phone, sees the outstanding question and answers it. When the laptop reconnects, both devices agree on what happened. Claude received one decision and kept working throughout.

**A device owns its connection. The host owns the live agent connection.** Losing a device must never, by itself, interrupt a turn, deny a permission or close a shared session.

## Layers

![Two devices connect through an encrypted relay to one ACP multiplexer and a separate HTTP workspace service](acp-mux/layers.svg)

The blue path carries ACP messages using Codette's encrypted WebSocket binding. Green carries HTTP workspace operations. Orange uses [ACP over stdio](https://agentclientprotocol.com/protocol/v2/transports) to reach the [Claude ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp), which uses the Claude Agent SDK. One adapter connection can carry multiple sessions when the adapter supports it. Start with one adapter in one trusted host/account context. Never pool unrelated accounts.

[Open the interactive routing diagram](acp-mux/routing.html) locally to explore request IDs, updates, permissions and late joins. The diagram is self-contained and uses illustrative IDs. Repository browsers may show the HTML source.

### What changes from master

| Today | Proposed |
|---|---|
| [ChatLayout](../client/src/lib/ChatLayout.svelte) connects, parses Claude lines, reconciles history and handles prompts for the selected chat. | The UI observes a headless Codette client. Changing the visible chat leaves other pending requests intact. |
| [Host session code](../host/session.js) spawns Claude or calls its SDK directly. | The host starts an ACP adapter. The adapter owns Claude-specific calls and message translation. |
| [Relay](../server/src/index.js) broadcasts selected event types and forwards browser messages over a shared host socket. | The relay routes opaque, individually addressable channels. The mux decides which devices receive each ACP message. |
| [HTTP workspace reads](../client/src/utils/api.js) and history requests go through the relay to host RPC. | Keep workspace HTTP. Move active conversation synchronization to ACP once history and replay parity are demonstrated. |

### Ownership and exclusions

| Component | Owns | Can be tested without |
|---|---|---|
| Svelte UI or CLI | Navigation, selection, drafts, presentation | Wire messages, authentication, agent processes |
| Headless Codette client | ACP client, observable session views, transcript reduction, reconnect and local cache | Svelte, Claude SDK, mux internals |
| Transport and relay | Authentication, channel lifetime, routing, delivery. Endpoints encrypt and decrypt. | Transcript parsing, tool policy, ACP method dispatch |
| ACP multiplexer | Connection negotiation, request correlation, subscriptions, shared decisions, join ordering | HTTP, WebSockets, credentials, Claude types, UI |
| Host runtime | Adapter startup, workspace policy, process failure and shutdown | Browser state, transcript rendering |
| Workspace service | Authorized filesystem and Git operations | ACP, live agent turns |
| Claude ACP adapter | Claude-specific session and tool behavior | Codette |

The mux speaks the agent side of ACP to devices and the client side to the adapter. **One shared implementation** holds per-connection records. No agent process or session manager is allocated per device. A byte-forwarding relay alone cannot implement this contract.

## Client boundary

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

## Multiplexer contract

Start with two Codette clients supporting the same pinned ACP v2 profile. Negotiate each device independently. Advertise only features the mux and adapter can actually deliver. The host chooses a stable adapter capability set before devices join. A phone cannot renegotiate the shared connection. Reject incompatible clients explicitly. Do not advertise filesystem, terminal, elicitation or other client callbacks without an owner and a routing policy. Never broadcast a request with side effects to multiple executors.

| Incoming traffic | Mux action |
|---|---|
| Device `initialize` | Answer using the supported profile and that device's capabilities. |
| `session/list`, ordinary prompt and configuration requests | Validate access, translate the RPC ID, forward the payload and return the response or error only to its caller. Publish resulting updates to subscribers. |
| `session/new` | Establish the session and subscribe the creator. Buffer early updates until ownership is known. |
| `session/resume` | Distinguish restoring an inactive session from joining a live one. Serialize joins for the same session. |
| `session/update` | Deliver in order to authorized subscribers of that session. Isolate replay from live traffic. |
| `session/request_permission` | Keep one pending decision and issue a separate request to each eligible device. |
| `$/cancel_request` | Translate in the sender's request namespace. Withdraw outstanding copies when the adapter cancels. |
| `session/cancel` | Explicitly interrupt shared work when authorized. Invalidate pending decisions for the cancelled work. |
| `session/close` or device disconnect | Detach that device. Keep the adapter alive even when the last observer leaves during a turn. |

Keep four kinds of routing state, plus bounded buffers during joins.

- **Connections** carry a unique connection generation, principal, negotiated profile and outbound queue. A reconnect creates a fresh generation.
- **Subscriptions** associate a host-scoped session with live or catching-up devices. Session IDs and tool IDs retain their agent meaning.
- **In-flight calls** map adapter RPC IDs back to the originating connection generation and caller ID. Preserve string and numeric IDs. A and B can both send ID 7. Replies to 101 and 102 must still reach the right devices in either order. Retire mappings on completion or failure.
- **Pending decisions** associate an adapter request with its session, offered options and per-device request IDs. Scope IDs by direction and connection generation. Multiple simultaneous requests are valid.

On detach, retire that device's routes and outstanding copies. Continue consuming any outstanding agent replies needed to maintain shared state. Never deliver a late reply to a reused channel. Bound each device's queue and detach a slow reader for resynchronization instead of blocking every other reader. Do not automatically repeat a prompt whose acceptance is unknown.

### Permission handoff

```mermaid
sequenceDiagram
    participant A as Laptop
    participant M as Shared mux
    participant C as Claude ACP
    participant B as Phone
    A->>M: Prompt in S
    M->>C: session/prompt
    C->>M: Request permission 8
    M->>A: Request 17
    A--xM: Disconnect
    Note over M,C: Request 8 remains open
    B->>M: Resume S
    M-->>B: Replay and current state, then resume result
    M->>B: Request 42 for the same decision
    B-->>M: Allow 42
    M-->>C: Selected option for 8
    A->>M: Reconnect and resume S
    M-->>A: Current state, no open permission
```

The mux checks membership, the request generation and the offered option, then atomically consumes the pending entry before sending the answer. First valid **explicit** selection wins. A disconnected device or a cancelled copy never counts as a denial. If an agent cancellation wins first, dismiss all copies and complete the cancellation handshake. No client may revive a closed decision.

```mermaid
sequenceDiagram
    participant A as Laptop
    participant M as Shared mux
    participant B as Phone
    participant C as Claude ACP
    C->>M: Request 8
    M->>A: Request 17
    M->>B: Request 42
    B-->>M: Deny 42
    Note over M: Close decision 8
    M-->>C: Denied once
    M->>A: $/cancel_request for 17
    A-->>M: Allow 17 already in transit
    Note over M: Discard stale response
```

A JSON-RPC response has no response of its own. Use cancellation to dismiss outstanding prompts. If clients need the exact winning choice, publish a negotiated [Codette extension](https://agentclientprotocol.com/protocol/v2/extensibility) keyed by a stable decision ID. Never infer that a local click won. Until synchronized, show the request as closed with outcome unknown.

**Cancellation case.** If A interrupts the turn while B is answering, mark the affected decision inactive before forwarding the interrupt. Dismiss the device copies. Complete the outstanding adapter request with the protocol's cancelled outcome and ignore B's late selection. If a selection already reached the adapter, an interrupt cannot retroactively revoke it.

### Late join and replay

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

If isolation cannot be demonstrated, use **host-retained replay** for live joins, as shown in the interactive diagram. Capture an ordered prefix from session creation or initial restore, take a sequence boundary, then queue later updates for the joining device. Replay the prefix, synchronize current state and drain the tail in order. Keep permission requests separate from historical messages. Bound retention and fail a join explicitly when the required prefix is unavailable. Reconstructing valid replay from live deltas requires ACP-specific work. Do not ship a raw frame log as a complete history.

## Relay and HTTP

The relay must preserve a logical bidirectional channel per device over the shared host socket. Today [the relay](../server/src/index.js) forwards device messages and broadcasts selected host events. Add channel open, data and close semantics with reconnect-safe identifiers, authorization tied to the authenticated host and delivery to a single intended recipient. Bind channel identity to the authenticated exchange. Keep ACP payloads opaque to the relay. Follow the [existing auth design](auth.spec.md) for enrollment and encryption. Validate channel isolation through the real relay.

Keep file, directory and Git requests on HTTP. Preserve existing encrypted path handling, HTTP validators and browser revalidation. A `304` can save browser bandwidth while still requiring a trip from relay to host. Test both unchanged and changed files. Keep legacy HTTP history available during migration. A client must use one authoritative history source for a given view to avoid double-appending ACP replay and HTTP results.

A device or relay outage leaves the local adapter running. After a relay restart, establish new channels and resynchronize. Adapter death is different. Invalidate outstanding IDs and decisions, report interrupted or unknown work, and restore persisted sessions only where supported. Never claim that an in-memory callback survived process death.

## Testing strategy

**Run the same user scenario through two production Codette clients.** Change the fixture underneath them. Keep actual browser and Claude end-to-end tests.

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
