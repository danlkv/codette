# Web-chat wrapper for claude.

1. Server serves a chat-like svelte webapp. Webapp accepts on login/password
2. Server listens for chat events from host and passes them onto user. Receives
   user messages and passes back to host.
3. Host: starts claude in background with json protocol. Connects to server.
   allows user to talk to claude through web. Renders chat in CLI just as normal claude would.

## Web UI

### Message rendering
- Assistant responses rendered as markdown (bold, italic, code blocks, lists, tables, links).
- User messages shown as plain pre-wrapped text.
- Streaming cursor (▌) appended to the last paragraph during generation.

### Tool display
Each tool call shown as a single row beneath the message text:
```
⚙ ToolName  <key arg>
```
Key arg extracted per tool:
- **Bash** — first non-comment line of the command
- **WebSearch** — the query string
- **Read** - file path
- **Write / Edit** — file path, expand to see content
- **Grep** — pattern

### Interactive tool blocks
Certain tools render as interactive blocks instead of the standard tool row:
- **AskUserQuestion** → `QuestionBlock`: clickable option buttons, "Other" free text input. A single single-select question responds on first answer (option click or Other send). Any other shape (multi-question, multiSelect) records answers — a sent Other text collapses into a selected row — and submits via a "Submit answers" button, enabled once every question is answered.
- **ExitPlanMode** → `PlanBlock`: shows allowed tools/prompts from the plan, "view plan" button to open the `.md` plan file in the file viewer, Approve/Reject buttons (reject accepts optional feedback).
- **Other tools** (when `--permission-mode default`) → `PermissionBlock`: tool name + collapsible input detail, Allow/Deny buttons.

Active (unresolved) blocks have a colored border (amber for question/permission, blue for plan). Resolved blocks fade to neutral border + reduced opacity. See [`protocol.spec.md`](protocol.spec.md) for permission mode behavior by backend and history replay semantics.

### Slash commands

Claude Code owns command semantics; codette-specific behavior is spelled
`/codette-*`. Backends (`sdk`/`spawn`) per [`protocol.spec.md`](protocol.spec.md);
Claude Code command types per [`claude-code-cli.md`](claude-code-cli.md).

**Terms.**
- *Registry* — commands the running backend accepts (`init.slash_commands`). Opaque to codette.
- *Passthrough* — a slash message forwarded unmodified as a user message; Claude Code produces the outcome, including `Unknown command: /x` and `/x isn't available in this environment.`
- *Codette command* — `/codette-*`, defined here. View kind: client-only. Action kind: effect reaches the host/agent.
- *SDK-mapped command* — a Claude Code command absent from the `sdk` backend's registry because the SDK exposes a dedicated method; codette routes it to that method.

**Dispatch order** (input bar):
1. Codette command (exact match) → per its kind.
2. SDK-mapped command, when absent from the active backend's registry → `agent_ctl` (see [`protocol.spec.md`](protocol.spec.md)).
3. Any other `/`-prefixed text → passthrough.
4. Otherwise → normal message.

**Codette commands**

| Command | Kind | Effect |
|---------|------|--------|
| `/codette-status` | view | host/ws connection status |
| `/codette-inline-files` | action | send inline-file-viewer prompt |
| `/codette-html-render` | action | send HTML-render prompt |

**SDK-mapped commands**

| Command | SDK method |
|---------|-----------|
| `/model <alias\|id>` | `setModel()`; idle session → applied via resume; before the session exists → queued and applied at session start. Outcome is host-confirmed via `agent_ctl_result` — the client never displays success locally. The context bar shows the current model alongside token usage |

The current model is read from the last assistant message's `model` field.

**Completion.** Suggestions = active registry ∪ codette commands ∪ SDK-mapped
commands; `/model` completes its argument from the host-fetched model list
(SDK `supportedModels()`, carried in `session_list`), with alias fallback
before the fetch lands; free-form ids are accepted.

**Rendering.** Local command output arrives as synthetic assistant messages
(result `num_turns: 0`; no cost footer). Compact progress arrives as
`system/status` events. Replayed history contains `system/local_command`
lines and `<command-name>`/`<local-command-stdout>` markup; both render as
command chips + output, not raw markup.


### Session management

Claude has /resume. We support list of sessions in collapsible sidebar.
Webapp receives list of sessions and what agents are active and with what sessions.

Common flow - active agent up and standby, cold start.
1. User opens webapp, app loads list of sessions and last message timestamps.
2. app opens the session, displays a "ai" marker in top bar to indicate agent is up, requests chat
   history.
   - list of sessions has dot indicator left of session title: green = agent idle/standby, orange pulsing = agent running. No dot for just-selected inactive session.
   - Active agent sessions show interrupt (⊘) and stop (■) buttons. Inactive sessions show delete (×) button instead.
3. server forwards request to host, logs message.
4. host finds jsonl storage corresponding to the session, passes it to client through server
5. Client loads the messages, caches into local storage.
6. User sends a message, it gets passed to claude through server (logs) and host. websocket.
7. Claude works, producing messages, user sees the messages in order.
8. User disconnects, claude may continue running and producing messages.

Then:
active agent up and responding, hot start.
1. User (re)loads app. App requests list of sessions+timestamps, active agents
2. app sees that active session is in local storage. If timestamp is more recent than the recent
   message in local storage, it requests chat history (with since=timestamp).
3. User starts receiving new messages through websocket.
4. User switches to another session, app requests chat history (if not cached)
5. History is displayd in chat, topbar agent indicator is inactive, messages displayed.
6. Button next to textboxs says "send and start".
7. User switches back to session with active agent. Messages were obtained in background and are now
   displayed. Claude keeps thinking.
8. User interrupts an agent, host sends SIGUSR1 to interrupt Claude. 
9. Clicks active agent indicator to stop agent process. 
10. Indicator turns to cross user may delete the session. topbar agent indicator turns inactive.

Multi-client.
no agents running.
1. Client joins session, requests run state (sesions+timestamps, active agents).
2. User sees last session, "send and start" button. types message, sends and agents starts up on
   host.
3. Another client connects to server. Requests sessions+timestamps, active agents.
4. New client requests history and starts receiving new messages from claude just like first client.
5. New client switches to session B and sees the messages, caches them.
6. Original client still sees session A.
7. New client deletes a session C, once host deletes it, server broadcasts new session list.
8. Original client's ui stops showing session C in list.

Full-screen overview of past work across locations: [`dashboard.spec.md`](dashboard.spec.md).

### File management

As a subsection in sidebar below session list section, user can explore directory tree at session's
home dir. User can click on a file and the main area
will render the file instead of chat.

### Inline file viewer

Agent can quote source files inline in chat using a `sourcefile` code fence. The UI renders
it as a scrollable file panel instead of raw code. When creating a new session, the user can
check "instruct agent to use inline file viewer" — this appends a system prompt teaching the
agent the syntax. See `inline-file.spec.md`.

## Host terminal
- Colored output: `you` (blue), `claude` (green), tool calls (yellow + dim summary), cost (dim).
- Tool summary shown inline: `⚙ Bash  echo "hello"`, `⚙ Read  src/index.js`, etc.

### Multi-host

- Host connects to the server and specifies user and password to use.
- Server checks if there exists an active user with same name and accepts if not.
- Client(s) may connect to the particular host, specifying their username and password that host
  declared.
- Server has no client config


## Host Setup

### Install

Server serves a shell script at `GET /install.sh` with `SERVER_URL` baked in.

```
curl -fsSL https://your-server:3000/install.sh | sh
```

The script:
1. Clones the GitHub repo into `~/.local/share/codette/`
2. Installs production dependencies for the root, host and adapters packages.
3. Writes `~/.config/codette/config.json` with the server URL.
4. Symlinks `~/.local/bin/codette` → `~/.local/share/codette/host/index.js`
5. If `~/.local/bin` is not in `$PATH`, prints the `export PATH=…` line.
6. Prints `Run: codette login`

### Activation (one-time, per username)

After install, run:

```
codette login
```

The CLI will:
1. Prompt for a username (defaults to `$(whoami)`; checks availability on the server).
2. Prompt for a browser password (used for the chat-domain HMAC auth flow — unrelated to host enrollment).
3. Open a browser tab at the server's picker page.
4. Wait for the user to pick an IdP — "Sign in with Google" or "Try without an account" — and complete that IdP's flow.
5. Poll the server until registration is confirmed.
6. Write `~/.config/codette/credentials.json` (mode 0600):
   ```json
   { "server": "wss://your-server:3000", "username": "dan", "password": "a3kR4mXq2p" }
   ```
7. Print `✓ Registered. Run codette to start the host.`

No `hostKey` or `refresh_token` is stored — the host's keypair (`host-key.pem`) is the identity.

### Startup

```
codette
```

The host signs a fresh handshake JWT with `host-key.pem` and connects to the server.

On connect it prints the server URL and credentials so the user can log in via the browser:
```
Claude Web Host  wss://your-server:3000
  Serving clients as: dan
```

### Config precedence

CLI flags → `~/.config/codette/credentials.json` → `~/.config/codette/config.json` → env vars → defaults.

| Setting | Config key | Env var | CLI flag | Default |
|---------|-----------|---------|----------|---------|
| Server URL | `server` | `CODETTE_SERVER_URL` | `--server`, `-s` | `ws://localhost:3000` |
| Username | `username` | `CODETTE_USERNAME` | `--username`, `-u` | `$(whoami)` |
| Password | `password` | `CODETTE_PASSWORD` | `--password`, `-p` | `changeme` |

### CLI

```
codette [options]          # connect to server
codette update             # git pull + npm install
```

### Update

`codette update` pulls latest source and reinstalls host dependencies.

### Login page

When no host is connected, the login page displays:
```
Download and install host:
  curl -fsSL https://your-server:3000/install.sh | sh
```

## Deployment
- Server in Docker, port bound to localhost only.
- nginx reverse proxy at `chat.example.com` with Let's Encrypt SSL.
- Host connects locally via `wss://chat.example.com`.
