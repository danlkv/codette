# Codette

<p align="center">
  <img src="doc/Codette-mobile-dark-pendulum.png" width="320" alt="Codette mobile UI" />
</p>

> Control your local Claude Code from a mobile-friendly browser UI, anywhere. Self-hosted, end-to-end encrypted, with multi-host multi-device support.

A three-piece system that lets you run Claude Code on your laptop and drive it from a browser on your phone, tablet, or any other machine. Kick off new prompts and watch output stream in real time — over the public internet, without exposing your machine.

## How it works

```mermaid
flowchart LR
    H["host<br/>(your laptop)<br/>runs Claude"]
    S["server<br/>(relay)<br/>routes messages"]
    C["client<br/>(browser on phone)<br/>Svelte SPA"]

    H <-->|WebSocket| S
    S <-->|WebSocket| C
```

- **host** — Node process on your local machine. Spawns Claude Code, connects to the server, streams output.
- **server** — Express + WebSocket relay. Routes messages between hosts and clients. Handles login, JWTs, file serving.
- **client** — Svelte SPA. Login, session sidebar, chat view with markdown and tool-call rendering, inline file panels.

Run the server anywhere reachable from the public internet (a $5/mo VPS works). Run the host on the machine where you want Claude to do real work. Open the client in any browser to drive it.

## Local web access

Run `codette --local --web` in a trusted workspace and open the private link
printed by the host. It listens on `127.0.0.1:3000`. Use `--port 0` to pick a
free port. The link grants access to the workspace and agent for the lifetime
of the host. Keep it private. The app clears the token from the URL and keeps
it in the current tab for reloads.

The browser shows the regular Codette app. Saved conversations, files and Git
changes load over HTTP without starting an agent. Sending a message starts the
agent and a live session over ACP on `/ws`, on the same mux as the terminal.
Browsers and terminals can join the same live session and answer its
questions. Open a saved Claude chat and send a message to continue it. The host
uses that chat’s working directory, even after a restart.

Choose **New session** to set a directory, agent and rendering preferences.
The private link covers the launch directory and its subdirectories. Use
`--no-dir-privacy` only if you intend to give the link access to other projects.
Choose **Model** above the composer to load the agent’s model, effort and
permission choices. Changing the model updates every device in that chat.
You can also use `/model <value>`. Choose the agent before the first message.

**Interrupt** cancels a turn. **Stop** closes the running session for everyone.
Saved history comes from Claude project files, Codex session files and the optional
OpenCode database. Dashboard activity comes from Claude project files only. Sign in to the selected
agent on the host before sending prompts.

Omit `--local` to serve the local view alongside a registered relay connection.
The local token only works on the loopback listener.

## OpenCode ACP v2 preview

Run these commands from a built Codette checkout on the host. The optional
installer uses Bash, curl, tar, npm and Node 22.13 or newer. It downloads and
checksums [OpenCode PR #56849](https://github.com/anomalyco/opencode/pull/56849)
at commit `8fa7bd6a69108f64a7089dd9d7c36533d61fe4fe` and installs Bun 1.4.2
and the locked CLI dependencies under your user data directory. This is an
unmerged preview. It leaves the system OpenCode executable in place.

```bash
./adapters/install-opencode.sh
oc="${XDG_DATA_HOME:-$HOME/.local/share}/codette-agents/opencode-acp-v2/current/opencode"
"$oc" auth login --standalone
```

Start or restart Codette in your project. The host detects the installed launcher
at startup and offers **OpenCode** in the agent selector. To use it by default,
run `codette --local --web --agent opencode`. In another terminal in the same
directory, run `codette chat --agent opencode` to join. Model, effort and mode
choices arrive when the session starts. For the first prompt you can pass
`--model provider/model` to the host.

The preview uses a separate SQLite database at
`${XDG_DATA_HOME:-$HOME/.local/share}/codette-agents/opencode.db`.
The host reads it directly for history, including after a restart. Existing
sessions from other installations are not automatically imported by Codette.
Manage deletion in OpenCode. The dashboard remains Claude-only.

For a custom install, set `CODETTE_OPENCODE_BIN` to the absolute path of the
ACP v2 launcher. To move the preview database, set `CODETTE_OPENCODE_DB` to
the same absolute path for the launcher, host and terminal clients. OpenCode
itself can migrate databases, so use a separate database for this preview.

To run the Chromium integration test with a scripted provider and isolated home,
install the normal test dependencies and run
`CODETTE_OPENCODE_BIN="$oc" npm run test:handoff`.

## Remote ACP preview

Run a registered host from the default directory for new chats. Use a relay and
browser build from this branch. Open the relay URL and sign in as usual.
Remote ACP is the default; the older client is still reachable with `?acp=0`.
Remote ACP requires end-to-end encryption. Both URLs show the account’s saved
sessions and dashboard.

To try a handoff without a model call, run `codette --web --port 0 --agent demo`.
Open the private local link and the remote ACP page. Type `ask` in either browser
and answer in the other, or join with `codette chat` in the same directory.
All three share one running session. Restarting the host ends its live sessions.

## Local chat

Run `codette --local` in a trusted workspace. In a second terminal, run
`codette chat` in the same directory. The host starts Claude on the first
connection. You can exit every chat with `/quit` and rejoin while the host
keeps running. Ctrl+C in the host terminal ends the session.

| Host command | Join from another terminal | Relay |
|---|---|---|
| `codette --local` | `codette chat` in the same workspace | Off |
| `codette --local --socket work` | `codette chat --socket work` from any directory | Off |
| `codette` | `codette chat` in the same workspace | On |
| `codette --socket work` | `codette chat --socket work` from any directory | On |

The first `codette chat` starts a session and later chats join it. When the
host has several live sessions, for example after a browser starts one, choose
one with `codette chat --session ID`. Use `codette chat --agent codex` to join
Codex on a host that defaults to Claude. Browsers share those sessions with
the terminal.

Local chat requires Unix and Node 22 or later. The host uses a hash of the
workspace’s canonical path for automatic discovery. Named sockets live at
`~/.codette-sockets/NAME.sock`. Processes under the same OS account can join,
prompt and approve tools. Local chat works without a Codette login.

Use `--agent codex` or `--agent claude` on the host to choose the terminal
agent. Sign in to that agent on this machine. Prompts can incur charges.
For an offline demo, run `codette --local --agent demo`, join with `codette chat`
and type `ask` for a permission or `question` for a form.

Use `/pending` to inspect questions, `/answer 1 2` to select option 2 for
request 1 and `/cancel` to interrupt a turn. Claude’s `AskUserQuestion` appears
as a form. Use `/answer 1 1,3` for multiple selections, `/answer 1 other your text`
for a custom answer or `/decline 1` to skip the form. Complete a multi-question
form on one terminal. Only the complete answer is sent.

### Run from a checkout

Run `npm ci`, `npm ci --prefix host` and `npm ci --prefix adapters` once.
For `--web`, also run `npm ci --prefix client` and `npm run build --prefix client`.
Use
`./host/index.js` in place of `codette` to run this checkout. For a one-terminal
development session, `npm run cli -- --agent demo` embeds the mux and stops it
on exit. That development command also accepts `--mux unix:work` or
`CODETTE_MUX=unix:work` to join a named host.
See [prototype limits](doc/acp-mux.implementation.md#running-the-prototype).

## Quick start

**Server** (run on a VPS or any internet-reachable machine):

```sh
npm ci --omit=dev && npm ci --prefix server && node server/src/index.js
```

**Host** (run on the machine where Claude runs):

```sh
./install.sh
codette login
codette
```

Or manually:

```sh
npm ci && npm ci --prefix host && npm ci --prefix adapters
./host/index.js login --server wss://yourserver
./host/index.js --server wss://yourserver
```

**Client** — the server serves the pre-built client from `client/dist/`. To rebuild:

```sh
cd client && npm install && npm run build
```

## Auth & encryption

The host generates an EC P-256 keypair on first run and sends the public key to the server. Clients log in with username + password via HMAC-based challenge-response; the host signs a JWT with its private key, the server verifies with the public key. The password never reaches the server.

When a password is set, the client and host independently derive AES-GCM-256 encryption keys from it. All message content is encrypted end-to-end — the server relays opaque ciphertext and cannot read session data, file contents, or git diffs. See [`doc/auth.spec.md`](doc/auth.spec.md) for the full protocol.

Multiple clients can connect to the same host. Multiple hosts (different usernames) can connect to the same server; the server routes messages by JWT.

## Environment variables

### Server

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server listen port |
| `SERVER_HOSTNAME` | _(required for `/install.sh`)_ | Hostname served in the install script |
| `PUBLIC_URL` | `http://localhost:PORT` | Used as JWT issuer and audience root |
| `CODETTE_DATA_DIR` | `/data/codette` | Stores `id-key.pem`, `username-owners.json`, `claim-limits.json` |
| `TRIAL_MAX_CLAIMS` | `5` | Max registrations per claim-limit key in the window |
| `TRIAL_WINDOW_MS` | `1296000000` (15d) | Sliding window for the claim-limits ledger |
| `CODETTE_TRACE` | off | Set to `1` for protocol-level trace logging |

External OIDC providers (Google, GitHub, …) are configured by uncommenting their entry in [`oidc-providers.jsonc`](oidc-providers.jsonc) and setting the env vars that entry references. The shipped template uses `<NAME>_OIDC_CLIENT_ID` / `<NAME>_OIDC_CLIENT_SECRET` per provider (e.g. `GOOGLE_OIDC_CLIENT_ID`, `GITHUB_OIDC_CLIENT_ID`). Any `${VAR}` referenced by an uncommented entry must be set — the server refuses to start otherwise, listing every missing variable.

### Host

| Variable | Default | Description |
|---|---|---|
| `CODETTE_SERVER_URL` | `ws://localhost:3000` | Server WebSocket URL |
| `CODETTE_USERNAME` | `$(whoami)` | Username for web login |
| `CODETTE_PASSWORD` | `changeme` | Password for web login (chat-domain HMAC) |
| `CODETTE_DATA_HOME` | platform default | Host data directory (`host-key.pem`, session names) |
| `E2E` | on | Set to `0` to disable e2e encryption (debug only) |

Legacy env vars also supported on host: `SERVER_URL`, `CLIENT_USERNAME`, `CLIENT_PASSWORD`.

## Registration

After installing, run `codette login` to register the host's identity with the server. The CLI:
1. Prompts for username and a browser password.
2. Opens the server's picker page in your browser.
3. After you pick an IdP — "Sign in with Google" or "Try without an account" — and complete it, polls until registration is confirmed.
4. Writes `~/.config/codette/credentials.json`.

The host receives no access or refresh tokens. The host's `host-key.pem` keypair is its identity; the IdP verification only authorizes the username binding.

## Related projects

- [Claude Code remote control](https://code.claude.com/docs/en/remote-control) — Anthropic's official remote access feature
- [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) — desktop-focused Claude Code web UI
- [chadbyte/clay](https://github.com/chadbyte/clay) — local daemon with multi-vendor support (Claude + Codex)
- [sugyan/claude-code-webui](https://github.com/sugyan/claude-code-webui) — local-only browser UI