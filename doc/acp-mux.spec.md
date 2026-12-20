# Sharing an agent session across devices

**A Codette session stays active when its last device disconnects.** Any authorized device can join the session, read the conversation and answer a pending question, even if another device started the turn.

For example, a laptop starts a task and goes offline while Claude waits for permission to run a command. The user opens the session on a phone and approves the command. Claude receives one answer. When the laptop reconnects, it shows the same conversation and no longer asks for permission.

## Architecture

**The host owns the session.** A browser can reach it directly or through a relay. Both modes serve the same Svelte app and expose the same two protocols.

| Browser operation | Protocol | Handled by |
|---|---|---|
| Start or join a chat, send a prompt, stream a reply, answer a question, change a model or cancel a turn | Agent Client Protocol (ACP) over WebSocket | Host ACP multiplexer (mux) |
| List chats, page through history, rename or delete a chat, browse files, inspect Git changes or open the dashboard | HTTP | Codette host |

The browser and terminal use the same headless Codette client. It maintains the transcript, session state and pending questions. Each UI selects what to show and keeps its own drafts.

Each client has its own ACP connection to the mux. The mux acts as an ACP agent toward devices and as an ACP client toward the selected agent. All subscribers to a session share one upstream connection. For example, the [Claude ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp) translates between ACP over [stdio](https://agentclientprotocol.com/protocol/v2/transports) and the Claude Agent SDK.

### Local web access without a relay

`codette --local --web` serves the app in the current workspace and issues a local access token. A browser can open a saved conversation or join a running session without relay enrollment. A terminal in that workspace can join the same session with `codette chat` over the private Unix socket.

![Local mode. The browser reaches serveCodette on the host. Its WebSocket connects to the mux in process. HTTP reads go directly to history and workspace services. The terminal joins the mux over a Unix socket.](acp-mux/local.svg)

The web listener binds to loopback by default. It checks the browser origin and authenticates HTTP data requests and WebSocket upgrades before granting access. Listening on another interface requires explicit configuration. The host enforces the same session and workspace permissions on every path.

### Remote web access through the relay

By default, `codette` connects to the relay, which serves the app. The host opens one outbound WebSocket to the relay. Each authenticated browser connection gets a separate channel on that socket. The relay forwards encrypted ACP messages on the channel and sends history and workspace requests to the host as RPCs.

![Remote mode. The browser reaches serveCodette on the relay. One host WebSocket carries separate ACP channels and host RPCs. The terminal still connects directly to the host mux.](acp-mux/remote.svg)

Local and remote access can run together. With `codette --web`, the host serves a local browser and connects to the relay. A local browser, a remote browser and a terminal can all join the same session. The first valid answer to a pending question wins across all three paths.

### The `serveCodette()` module

The host and the relay import the same web server. The caller supplies the listener address and four dependencies.

```js
const web = await serveCodette({ hostname, port, authenticate, connectAgent, history, workspace })
```

| Dependency | On the host | On the relay |
|---|---|---|
| `authenticate` | Verify the local token and identify the workspace owner. | Verify the browser’s credentials and bind the connection to the authorized account and host. |
| `connectAgent` | Open a device connection on the selected agent’s mux. | Open an opaque channel to that mux on the host connection. |
| `history` | Read saved conversation pages from the host. | Forward the page request to the host. |
| `workspace` | Read files, directories and Git data from the host. | Forward the workspace request to the host. |

`serveCodette()` serves the UI assets and calls `authenticate` before opening a device channel or reading data. It passes the verified identity to the selected service. Each WebSocket gets its own bidirectional stream from `connectAgent`. Closing that socket releases just that stream.

The web server forwards frames in order without interpreting ACP methods. The mux negotiates capabilities and coordinates subscriptions and decisions. The host starts and stops the adapters.

`await web.close()` stops the listener and closes its browser connections. Other listeners, terminal connections and running sessions remain active.

## Choosing an agent

When the host offers more than one agent, the user chooses an agent before starting a session. The session list and chat header identify the agent. A model change selects a model within that agent. It never moves the session to a different agent.

Each chat has its own working directory. The host checks a new directory against its access policy. A message to an existing chat uses the directory recorded for that chat. One agent can work in several directories at once.

The composer shows the model, effort and permission choices the agent offers. Opening the selector can start the adapter. It creates no chat. The first message uses the selected settings. When a device changes a live setting, the other devices see the agent’s confirmed selection.

Each agent has its own adapter connection. A client cannot start a session with an unavailable agent. If an agent becomes unavailable, the client keeps the draft and asks the user to choose again.

## Sessions and subscriptions

A device can subscribe to several sessions. A session can have several subscribers or none. Each subscription belongs to one connection and one session. Selecting another chat changes what the UI displays. The client continues to track pending requests in every session it has joined.

For a concrete example, see [two remote browsers sharing one Claude adapter](acp-mux/layers.svg). The diagram below shows a live session while the agent waits for permission. The forked end of each line marks the side that can have many instances.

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

A device request lasts only as long as its subscription and the underlying question remain open. Closing a subscription removes its copy of the request. The question itself belongs to the session and can outlive every subscription.

### What the client observes

- Creating a session subscribes the creator. Attaching to a session gives the device its current state and any requested history.
- A client can read session state synchronously and subscribe to changes. The public view includes the transcript, activity and pending requests. It hides RPC IDs and internal indexes.
- Accepting a prompt means the agent accepted the work. The client observes progress and completion separately, whichever device submitted the prompt.
- Detaching ends one subscription. Cancelling a turn affects every subscriber. Neither detaching nor disconnecting implies cancellation.

## Routing ACP messages

The mux negotiates capabilities with each device separately. It advertises only features it can deliver through the shared agent connection. A device cannot change another device's negotiated capabilities, workspace roots or MCP servers. The mux rejects incompatible clients and unauthorized operations. When the agent asks a client to run a command or write a file, the mux selects one authorized executor or rejects the request.

The arrows show the direction of each request or notification. Responses travel back to the caller. The mux can answer directly when it already has the necessary state.

| ACP message | Direction | What the mux does |
|---|---|---|
| `initialize` | Device → mux and mux → agent, independently | Negotiates the capabilities of this connection. |
| `session/list` | Device → mux | Lists the live sessions this device can join through the selected agent. |
| `session/options` | Device → mux → agent | Reads the available settings and commands without opening a session. |
| `session/prompt`, `session/set_config_option` | Device → mux → agent | Sends the result or error only to the caller. Subscribers receive any resulting session updates. |
| `session/new` | Device → mux → agent | Subscribes the creator and delivers any updates that arrived before the session ID was known. |
| `session/resume` | Device → mux, then mux → agent if needed | Restores an inactive session or joins a live one without changing its configuration. |
| `session/update` | Agent → mux → subscribers | Delivers updates in order to authorized subscribers. A joining device receives the current state, not earlier updates. |
| `session/request_permission` | Agent → mux → eligible devices | Sends each eligible subscriber a separate request for the same decision. |
| `elicitation/create` | Agent → mux → eligible devices | Sends a session form to subscribers that negotiated form support. |
| `$/cancel_request` | Either direction, from the original requester | Identifies the request on the sender's connection. If the agent withdraws a question, the mux withdraws every copy. |
| `session/cancel` | Device → mux → agent | Interrupts the shared turn and invalidates its pending decisions. |
| `session/close` | Device → mux | Ends the caller's subscription. Other devices stay attached. |
| `session/close` with `codette/stop` | Device → mux → agent | Closes the running session and tells every subscriber it has stopped. Saved messages remain available. |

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
    M-->>B: Current state, then resume result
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

## Saved history and live sessions

**The sidebar uses one list.** `GET /api/sessions` returns the chats visible to this user, including running chats. Each row identifies the agent, working directory and current activity. `GET /api/sessions/:id/history` returns a page of saved transcript entries.

Opening a saved chat reads its messages without starting an agent. Sending the next message continues the same chat. The host joins the running session if available. Otherwise it asks the agent to reopen the saved session once, even if two devices send at the same time. When the agent cannot reopen it, the user keeps the message draft and the saved conversation.

The browser can show the latest page, load earlier pages on scroll and revisit a completed session while its adapter is offline. A saved tool call describes past activity. Only a live ACP request can ask for a decision.

Saved history and the live stream use the same entry IDs. A message has the ID the agent gave it, and a tool call has its tool call ID. Each saved message carries the ID the live stream uses for it (see the [session history plan](session-history.plan.md)).

To show a running session, the client subscribes to live updates first and then reads saved history. It keeps one entry per ID:

- An entry that appears in both sources keeps the live version. A late HTTP response cannot replace a completed message with a shorter saved copy.
- A saved entry that the live stream has not mentioned keeps its place in the saved order. Live entries follow it.
- A message that was streaming when the device joined shows only the chunks received after joining. It becomes complete when the agent finishes it.

A reload or reconnect follows the same rules. Reading history never marks a session as attached or recreates a pending question.

## Joining a running session

Joining a session subscribes the device to it. The device receives the current state, open requests and every later update. It does not receive earlier updates over ACP: saved history provides them.

1. The mux sends the current activity before it returns the resume result. A session can already be running or waiting for input. The result cannot reset newer state.
2. The mux issues fresh device requests for permissions and forms that remain open. Historical tool calls alone never authorize actions or recreate prompts.
3. Existing subscribers continue to receive live updates once, in order.
4. The mux keeps no transcript. Joining works for any session length and any update kind.

A session that has not yet written saved history has received all of its updates through the live stream since it was created, so a device that was subscribed from the start has the complete transcript. A device that joins such a session later sees only updates sent after it joined, until the agent writes its history.

These rules apply to both an initial attachment and a reconnect. They follow the ACP [session setup](https://agentclientprotocol.com/protocol/v2/session-setup) and [permission](https://agentclientprotocol.com/protocol/v2/tool-calls) contracts.

## Transport and failures

A host never shares an adapter connection across unrelated accounts. For remote access, the [authentication and encryption specification](auth.spec.md) defines how the endpoints establish trust. The relay can route a channel without reading its ACP payloads, saved messages or encrypted paths.

Both deployments preserve HTTP caching. A browser can revalidate a file with an HTTP validator. When the validator matches, the server returns `304` without a response body. The relay may still contact the host to check whether the file changed. The host checks access before returning data or confirming a cached copy.

| Event | Observable result |
|---|---|
| A device falls behind | Other devices continue receiving updates. The slow device resynchronizes if it misses data. |
| A device loses its connection | The device reconnects and resumes. It never automatically resends a prompt whose acceptance is unknown. |
| The relay restarts | Local browsers and terminals continue working. Remote devices reconnect on new channels and resume their sessions. |
| The local web listener stops | Its browsers disconnect. Terminal and relay subscribers continue receiving updates. |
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
    F --> L["Direct WebSocket to host"]
    F --> R["WebSocket through relay"]
    F --> E["Authenticated relay · E2EE"]
    D --> M["Same host mux"]
    L --> M
    R --> M
    E --> M
    M --> S["Scripted ACP agent"]
    M --> C["Real Claude ACP adapter"]
```

| Level | Real components | Primary assertion |
|---|---|---|
| Mux unit | Mux, fake peers on both sides | Exact routing, ordering and cleanup under controlled interleavings |
| Client integration | Two headless clients, mux, in-memory channels, scripted agent | Observable state and decisions converge without sockets or Claude |
| Relay-less integration | Host running `serveCodette()`, browser, Unix socket CLI and scripted agent | Local authentication, handoff and HTTP reads without a relay |
| Relay integration | Same web module on the relay, real host connection, scripted agent | Per-device delivery, disconnects, paths and caching |
| Encrypted integration | Same fixture with enrollment, authentication and E2EE | No cross-channel delivery, no plaintext ACP content, encrypted file revalidation |
| Adapter integration | Two clients, mux and Claude ACP over local stdio | Negotiation, live resume, permission and history behavior without a relay |
| Full E2E | Headless clients, production relay, E2EE, host and real Claude ACP | Actual remote session continuity |
| Browser E2E | Two isolated Playwright contexts, Svelte and real Claude ACP, both locally and through the relay | User-visible handoff, reload, permission dismissal and files |

### Acceptance cases

| ID | Exercise | Pass condition |
|---|---|---|
| M1 | Two clients initialize and send the same RPC ID. Return replies in reverse order. | The agent sees distinct IDs. Each device receives only its own reply with its original ID. |
| M2 | A prompts in S, B joins mid-stream, another session T is active. | Matching ordered transcript for S, no duplicated chunks, no traffic from T without a subscription. |
| M3 | Disconnect A before B joins an outstanding permission. | B can answer without the original caller. Reconnected A sees no stale prompt. |
| M4 | Use ID 8 on both device connections. Deliver conflicting answers in both orders, then cancel first. | The adapter receives only the first valid selection. Cancellation first authorizes nothing. |
| M5 | Close one attachment, then all devices during generation. | No implicit cancel or close. Reattach to the same live session. |
| M6 | Race a live chunk with resume and change the joiner's roots. | The joiner receives the chunk once, after the current state. The workspace is unchanged. Other subscribers remain correct. |
| M7 | Stall a reader, reconnect with reused IDs, restart relay, then terminate the adapter separately. | Healthy clients progress, stale replies are ignored, adapter loss is surfaced. |
| M8 | Send a form and a permission together. Join from another device and answer the form there. | Only form-capable subscribers see the question. One valid submission or decline dismisses all copies. The permission stays open. |
| L1 | Start a relay-less host, prompt from the CLI and answer in a browser. Close both, then reopen the browser. | One session survives. The agent receives the answer once. The host makes no relay connection. |
| L2 | Try unauthenticated HTTP reads and WebSocket upgrades, then connect from a disallowed browser origin. | Each attempt fails before the host returns private data or opens an agent connection. |
| C1 | Choose a directory, agent and model, then change models with a second device attached. | The first turn reaches the chosen agent and model. Both devices show the next model. Other chats keep their settings. |
| C2 | Stop a saved chat, restart the host, read it and send another message. | Reading starts no agent. The next turn retains the ID, directory and earlier messages. Renaming and deleting the stopped chat update the list. |
| H1 | Page through saved history with the adapter stopped. Join while a message streams and delay one HTTP page until the message completes. | Browsing starts no agent. The completed message appears once, in its saved position. |
| R1 | Route simultaneous replies and session updates over one host socket with two channels and an unrelated account. | Replies reach only the caller. Updates reach only authorized subscribers. |
| R2 | Fetch a nested path containing spaces and Unicode, repeat with a validator, edit and fetch again. | Unchanged data returns `304`. Edits are visible and remote paths stay encrypted. Directory and Git reads still work. |
| B1 | Join from a terminal and both browsers. Restart the relay during a question. After the remote browser resumes, answer from both browsers and close the local listener. | Unaffected subscribers keep receiving updates. The agent stays active and receives exactly one answer. |
| E1 | Start from the laptop browser, approve on the phone, reload both and inspect a changed file. | Both show the same completed work, no duplicate permission and current file contents. |

The scripted agent makes timing and failures reproducible. Tests control when requests arrive and check both the public state of each client and the messages the agent receives. M1–M8 cover the mux and client. L1 and L2 run without a relay. R1 exercises relay routing. Run H1 and the HTTP checks in R2 against both deployments. B1 runs both at once. Browser tests use separate device contexts.

Real-agent tests exercise joining, handoff, conflicting replies and detachment (M2–M5) as well as the complete browser scenario (E1) in each deployment. A real permission request must come from the agent. A skipped run does not establish compatibility.

[Implementation notes](acp-mux.implementation.md) include the test fixture and migration steps.
