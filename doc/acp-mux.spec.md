# Sharing an agent session across devices

**A Codette session stays active when its last device disconnects.** Any authorized device can join the session, read the conversation and answer a pending question, even if another device started the turn.

For example, a laptop starts a task and goes offline while Claude waits for permission to run a command. The user opens the session on a phone and approves the command. Claude receives one answer. When the laptop reconnects, it shows the same conversation and no longer asks for permission.

## Architecture

![Laptop and phone share one host multiplexer and one Claude adapter. Files and Git use a separate HTTP service.](acp-mux/layers.svg)

Each device runs a **Codette client**. The client uses the Agent Client Protocol (ACP) for sessions and HTTP for workspace operations. The browser and CLI use the same client.

The **host** maintains a connection to the agent. Its **ACP multiplexer** (mux) serves all devices that share that connection. It acts as an ACP agent toward the devices and as an ACP client toward the agent. Joining a session creates a subscription on the host. It does not start another agent process.

The diagram shows the [Claude ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp) connected over [stdio](https://agentclientprotocol.com/protocol/v2/transports). The adapter translates between ACP and the Claude Agent SDK. Only the adapter needs to understand Claude's message format.

| Component | Responsibility | Independent of |
|---|---|---|
| Browser or CLI | Select a session, edit drafts and display results | Network messages and agent processes |
| Headless Codette client | Maintain the transcript, session state and pending requests on one device | UI framework and Claude SDK |
| Relay | Authenticate connections and route messages to the intended endpoint | ACP methods and conversation contents |
| Multiplexer | Route ACP requests, share updates and coordinate decisions | WebSockets, HTTP, credentials and Claude types |
| Host runtime | Manage the adapter process and enforce workspace policy | Device UI and transcript rendering |
| Workspace service | Authorize file, directory and Git operations | Active agent turns |

## Choosing an agent

When the host offers more than one agent, the user chooses an agent before starting a session. The session list and chat header identify the agent. A model change selects a model within that agent. It never moves the session to a different agent.

Each agent has its own adapter connection. A client cannot start a session with an unavailable agent. If an agent becomes unavailable, the client keeps the draft and asks the user to choose again.

## Sessions and subscriptions

A device can subscribe to several sessions. A session can have several subscribers or none. Each subscription belongs to one connection and one session. Selecting another chat changes what the UI displays. The client continues to track pending requests in every session it has joined.

The diagram shows a live session while the agent waits for permission. The forked end of each line marks the side that can have many instances.

```plantuml-svg
@startuml
hide circle
hide empty members
entity "Device connection" as Device
entity "Live session" as Session
entity Subscription
entity "Pending permission" as Decision
entity "Device request" as Request
Device --{ Subscription
Session --{ Subscription
Session --{ Decision
Subscription --{ Request
Decision --{ Request
@enduml
```

A device request lasts only as long as its subscription and the underlying permission remain open. Closing a subscription removes its copy of the request. The permission itself belongs to the session and can outlive every subscription.

### What the client observes

- Creating a session subscribes the creator. Attaching to a session gives the device its current state and any requested history.
- A client can read session state synchronously and subscribe to changes. The public view includes the transcript, activity and pending requests. It hides RPC IDs, replay cursors and internal indexes.
- Accepting a prompt means the agent accepted the work. The client observes progress and completion separately, whichever device submitted the prompt.
- Detaching ends one subscription. Cancelling a turn affects every subscriber. Neither detaching nor disconnecting implies cancellation.

## Routing ACP messages

The mux negotiates capabilities with each device separately. It advertises only features it can deliver through the shared agent connection. A device cannot change another device's negotiated capabilities, workspace roots or MCP servers. The mux rejects incompatible clients and unauthorized operations. When the agent asks a client to run a command or write a file, the mux selects one authorized executor or rejects the request.

The arrows show the direction of each request or notification. Responses travel back to the caller. The mux can answer directly when it already has the necessary state.

| ACP message | Direction | What the mux does |
|---|---|---|
| `initialize` | Device → mux and mux → agent, independently | Negotiates the capabilities of this connection. |
| `session/list`, `session/prompt`, `session/set_config_option` | Device → mux → agent | Sends the result or error only to the caller. Subscribers receive any resulting session updates. |
| `session/new` | Device → mux → agent | Subscribes the creator and delivers any updates that arrived before the session ID was known. |
| `session/resume` | Device → mux, then mux → agent if needed | Restores an inactive session or joins a live one without changing its configuration. |
| `session/update` | Agent → mux → subscribers | Delivers updates in order to authorized subscribers. Only the joining device receives its replay. |
| `session/request_permission` | Agent → mux → eligible devices | Sends each eligible subscriber a separate request for the same decision. |
| `elicitation/create` | Agent → mux → eligible devices | Sends a session form to subscribers that negotiated form support. |
| `$/cancel_request` | Either direction, from the original requester | Identifies the request on the sender's connection. If the agent withdraws a question, the mux withdraws every copy. |
| `session/cancel` | Device → mux → agent | Interrupts the shared turn and invalidates its pending decisions. |
| `session/close` | Device → mux | Ends the caller's subscription. Other devices stay attached. |

### When request IDs change

An RPC ID identifies a request on one connection, in the direction in which the request was sent. The mux can preserve the ID whenever it is free on the outgoing connection.

- **One question, two devices.** The agent sends permission request 8. The mux can use 8 on both the laptop and phone connections. Either reply identifies the same decision. The connection tells the mux which device answered.
- **Two calls, one agent.** The laptop and phone each send a different request with ID 7. If both calls are outstanding on the shared agent connection, they need distinct IDs there. The mux returns each reply to its caller with the original ID and type, even if the replies arrive out of order.

A reconnect creates a new connection. A late reply from a previous connection cannot answer a new request, even if it has the same ID.

[Explore the routing diagram](acp-mux/routing.html) to see requests, updates, permissions and late joins with example IDs.

## Permissions and questions

**The first valid choice the mux receives decides the request.** The device must still have access to the session and must choose an option the agent offered. Each pending permission has its own decision, even when the agent asks several questions in one turn.

A form asks for information. A device may submit an answer that matches the form schema or decline the form. The same first-answer rule applies. A partial draft stays on the device. If that device disconnects, another subscriber can answer the entire form. Answering a form never grants a tool permission.

### The initiating device disconnects

```mermaid
sequenceDiagram
    participant A as Laptop
    participant M as Shared mux
    participant C as Claude ACP
    participant B as Phone
    A->>M: Prompt in S
    M->>C: session/prompt
    C->>M: Request permission 8
    M->>A: Request 8
    A--xM: Disconnect
    Note over M,C: Request 8 remains open
    B->>M: Resume S
    M-->>B: Replay and current state, then resume result
    M->>B: Request 8 for the same decision
    B-->>M: Allow 8
    M-->>C: Selected option for 8
    A->>M: Reconnect and resume S
    M-->>A: Current state, no open permission
```

### Two devices answer

The mux closes the decision before it forwards the winning answer. It cancels the other device requests and ignores any replies already in transit. A local click alone cannot tell a device which answer won. If the device knows only that the question closed, it dismisses the prompt without claiming a particular outcome.

```mermaid
sequenceDiagram
    participant A as Laptop
    participant M as Shared mux
    participant B as Phone
    participant C as Claude ACP
    C->>M: Request 8
    M->>A: Request 8
    M->>B: Request 8
    B-->>M: Allow 8
    Note over M: Close decision 8
    M-->>C: Allow 8 once
    M->>A: $/cancel_request for 8
    A-->>M: Deny 8 already in transit
    Note over M: Discard stale response
```

### The turn is cancelled

If the agent withdraws the request or a user interrupts the turn before a choice wins, the mux closes the affected decisions and dismisses their device requests. It returns `outcome: cancelled` for a permission and `action: cancel` for a form. A delayed approval cannot authorize a tool after cancellation. An interrupt cannot revoke a decision already delivered to the agent.

## Joining a running session

When a device joins, it receives the history it requested and the current session state. Existing subscribers continue to receive live updates once, in order. They never receive another device's history replay.

1. The joining device receives the requested history in order. The mux keeps live updates separate so the transcript contains no gaps or duplicate chunks.
2. For a requested replay, the mux sends `replay_complete` exactly once, even for empty history. It omits the marker when the device requested no replay. If replay fails before the marker, the client treats the history as incomplete.
3. The mux synchronizes current activity before it returns the resume result. A session can already be running or waiting for input. The result cannot reset newer state.
4. The mux issues fresh device requests for permissions and forms that remain open. Historical tool calls alone never authorize actions or recreate prompts.

These rules apply to both an initial attachment and a reconnect. They follow the ACP [session setup](https://agentclientprotocol.com/protocol/v2/session-setup) and [permission](https://agentclientprotocol.com/protocol/v2/tool-calls) contracts.

## Transport and failures

Each device has a separate authenticated channel through the relay. The relay can route encrypted messages without reading their ACP payloads. A host never shares an adapter connection across unrelated accounts. The [authentication and encryption specification](auth.spec.md) defines how the endpoints establish trust.

File, directory and Git operations use HTTP independently of agent activity. Encrypted paths and HTTP validators allow a browser to revalidate a cached file. A `304` avoids downloading the file again. The relay may still contact the host to check whether the file changed.

| Event | Observable result |
|---|---|
| A device falls behind | Other devices continue receiving updates. The slow device resynchronizes if it misses data. |
| A device loses its connection or the relay restarts | The host keeps the agent running. Devices reconnect and resume their sessions. A client never automatically resends a prompt whose acceptance is unknown. |
| The adapter exits | The host invalidates pending requests and reports interrupted work or unknown status. Restoring saved history cannot restore an outstanding callback. |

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
| Adapter integration | Two clients, mux and Claude ACP over local stdio | Negotiation, live resume, permission and history behavior without a relay |
| Full E2E | Headless clients, production relay, E2EE, host and real Claude ACP | Actual remote session continuity |
| Browser E2E | Two isolated Playwright contexts, Svelte, production stack and real Claude ACP | User-visible handoff, reload, permission dismissal and files |

### Acceptance cases

| ID | Exercise | Pass condition |
|---|---|---|
| M1 | Two clients initialize and send the same RPC ID. Return replies in reverse order. | The agent sees distinct IDs. Each device receives only its own reply with its original ID. |
| M2 | A prompts in S, B joins mid-stream, another session T is active. | Matching ordered transcript for S, no duplicated chunks, no traffic from T without a subscription. |
| M3 | Disconnect A before B joins an outstanding permission. | B can answer without the original caller. Reconnected A sees no stale prompt. |
| M4 | Use ID 8 on both device connections. Deliver conflicting answers in both orders, then cancel first. | The adapter receives only the first valid selection. Cancellation first authorizes nothing. |
| M5 | Close one attachment, then all devices during generation. | No implicit cancel or close. Reattach to the same live session. |
| M6 | Race a live chunk with resume, interrupt replay, test empty history and change the joiner's roots. | No silent gaps, false completion or changed workspace. Other subscribers remain correct. |
| M7 | Stall a reader, reconnect with reused IDs, restart relay, then terminate the adapter separately. | Healthy clients progress, stale replies are ignored, adapter loss is surfaced. |
| M8 | Send a form and a permission together. Join from another device and answer the form there. | Only form-capable subscribers see the question. One valid submission or decline dismisses all copies. The permission stays open. |
| R1 | Route simultaneous replies and session updates over one host socket with two channels and an unrelated account. | Replies reach only the caller. Updates reach only authorized subscribers. |
| R2 | Fetch a nested path containing spaces and Unicode, repeat with a validator, edit and fetch again. | Same bytes revalidate, edits are visible, encrypted paths stay opaque. Directory and Git reads still work. |
| E1 | Start from the laptop browser, approve on the phone, reload both and inspect a changed file. | Both show the same completed work, no duplicate permission and current file contents. |

The scripted agent makes timing and failures reproducible. Tests control when requests arrive and check both the public state of each client and the messages the agent receives. M1–M8 cover the mux and client behavior. R1 and R2 require real servers. Browser tests use separate device contexts.

Real-agent tests exercise joining, handoff, conflicting replies and detachment (M2–M5) as well as the complete browser scenario (E1). A real permission request must come from the agent. A skipped run does not establish compatibility.

[Implementation notes](acp-mux.implementation.md) include the test fixture, migration steps and replay alternatives.
