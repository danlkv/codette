# Session history module

**Goal.** Saved history works for any agent, and the browser shows saved and live messages as one list. Reading history never starts an agent.

**Merge.** For a running session the browser builds one message list from two sources: saved history (read from the session's file over HTTP) and the live stream (updates received after joining). Saved messages keep their order. A live message replaces the saved message with the same ID; a live message with a new ID goes last. Each message appears once, in its newest version (see [saved history and live sessions](acp-mux.spec.md#saved-history-and-live-sessions)).

The merge needs the same IDs in both sources, not the same format:

| Saved Claude record | ID the live stream uses |
|---|---|
| Assistant message | `'msg:' +` Anthropic `message.id` |
| User message | `'msg:' +` record `uuid` |
| Tool use and its result | `'tool:' +` `tool_use.id` |

Codex saves a thread in `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`. Each finished item is an `item_completed` event; codex-acp sends the same item IDs live:

| Saved Codex item | ID the live stream uses |
|---|---|
| `AgentMessage` | `'msg:' +` item `id` |
| `UserMessage` | `'msg:' +` item `client_id` (the prompt's `messageId`), or `id` when typed outside ACP |
| `CommandExecution`, `FileChange` and other tools | `'tool:' +` item `id` |

## Done

- The Claude history parser (`client/src/lib/parser.js`) stores this ID on each message as `key`.
- `mergeById` (`client/src/acp/transcript.js`) merges by ID, using a map from ID to position.
- A session reads saved history again each time it subscribes, so no message falls between the read and the join.
- A terminal that joins prints the last saved messages (`cli/saved.js`).
- Codex history. `host/history.js` lists Codex threads beside Claude sessions and pages only their `item_completed` lines; threads with a parent (reviews, subagents) are not listed. `shared/acp/codex-history.js` converts the items to ACP transcript entries, which the browser renders with `toChatMessages`, the live renderer, and the terminal prints.
- The mux sends a joining device the current state and open requests, then later updates. It keeps no transcript and has no replay limits.

## Next

1. **Saved Claude history through the live renderer.** Codex history already converts to ACP updates and renders with `toChatMessages`. Doing the same for Claude removes the visual differences between saved and live Claude messages and the separate history parser.

Sessions created outside Codette, such as a terminal `claude` run, are listed and read the same way. Sending a message to one resumes it through the adapter. If the terminal still runs the same session, both append to its file; this is not a concern, because refreshing Codette shows the file as it is.

## Open questions

- Should the dashboard read the same module? It reads Claude files today.
