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

| ACP message | What the mux does |
|---|---|
| `initialize` | Negotiates the capabilities of this connection. |
| `session/list`, `session/prompt`, `session/set_config_option` | Sends the result or error only to the caller. Subscribers receive any resulting session updates. |
| `session/new` | Subscribes the creator and delivers any updates that arrived before the session ID was known. |
| `session/resume` | Restores an inactive session or joins a live one without changing its configuration. |
| `session/update` | Delivers updates in order to authorized subscribers. Only the joining device receives its replay. |
| `session/request_permission` | Sends each eligible subscriber a separate request for the same decision. |
| `$/cancel_request` | Identifies the request on the sender's connection. If the agent withdraws a question, the mux withdraws every copy. |
| `session/cancel` | Interrupts the shared turn and invalidates its pending decisions. |
| `session/close` | Ends the caller's subscription. Other devices stay attached. |

RPC request IDs are local to a connection and direction. If two devices both send request 7, the mux distinguishes the calls and sends each reply to the right caller with its original ID and type. A reconnect creates a new connection even when the device reuses an ID. A late reply cannot cross that boundary.

[Explore the routing diagram](acp-mux/routing.html) to see requests, updates, permissions and late joins with example IDs.

## Permission decisions

**The first valid choice the mux receives decides the request.** The device must still have access to the session and must choose an option the agent offered. Each pending permission has its own decision, even when the agent asks several questions in one turn.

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

### Two devices answer

The mux closes the decision before it forwards the winning answer. It cancels the other device requests and ignores any replies already in transit. A local click alone cannot tell a device which answer won. If the device knows only that the question closed, it dismisses the prompt without claiming a particular outcome.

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

### The turn is cancelled

If the agent withdraws the request or a user interrupts the turn before a choice wins, the mux closes the affected decisions and dismisses their device requests. It completes the cancelled requests with the ACP cancelled outcome. A delayed approval cannot authorize a tool after cancellation. An interrupt cannot revoke a decision already delivered to the agent.

## Joining a running session

When a device joins, it receives the history it requested and the current session state. Existing subscribers continue to receive live updates once, in order. They never receive another device's history replay.

1. The joining device receives the requested history in order. The mux keeps live updates separate so the transcript contains no gaps or duplicate chunks.
2. For a requested replay, the mux sends `replay_complete` exactly once, even for empty history. It omits the marker when the device requested no replay. If replay fails before the marker, the client treats the history as incomplete.
3. The mux synchronizes current activity before it returns the resume result. A session can already be running or waiting for input. The result cannot reset newer state.
4. The mux issues fresh device requests for permissions that remain open. Historical tool calls alone never authorize actions or recreate prompts.

These rules apply to both an initial attachment and a reconnect. They follow the ACP [session setup](https://agentclientprotocol.com/protocol/v2/session-setup) and [permission](https://agentclientprotocol.com/protocol/v2/tool-calls) contracts.

## Transport and failures

Each device has a separate authenticated channel through the relay. The relay can route encrypted messages without reading their ACP payloads. A host never shares an adapter connection across unrelated accounts. The [authentication and encryption specification](auth.spec.md) defines how the endpoints establish trust.

File, directory and Git operations use HTTP independently of agent activity. Encrypted paths and HTTP validators allow a browser to revalidate a cached file. A `304` avoids downloading the file again. The relay may still contact the host to check whether the file changed.

| Event | Observable result |
|---|---|
| A device falls behind | Other devices continue receiving updates. The slow device resynchronizes if it misses data. |
| A device loses its connection or the relay restarts | The host keeps the agent running. Devices reconnect and resume their sessions. A client never automatically resends a prompt whose acceptance is unknown. |
| The adapter exits | The host invalidates pending requests and reports interrupted work or unknown status. Restoring saved history cannot restore an outstanding callback. |

[Implementation notes and testing strategy](acp-mux.implementation.md)
