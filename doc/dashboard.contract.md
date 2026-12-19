# Dashboard host module: contract

Interface of the host code that turns session transcripts into dashboard data. Tests and
implementation are written separately from this file and from
[`dashboard.spec.md`](dashboard.spec.md) (sections *Data*, *Filter practices*, *Shell
parsing*). The spec defines behavior; this file fixes names, signatures and shapes.

All code is ES modules under `host/dashboard/`. Tests use `node:test` and live next to the
code as `*.test.js`. No function reads the filesystem except `createIndex`. Times are epoch
milliseconds.

## Harness-generic design

```
transcript text ──reader (one per harness)──▶ Item[] ──filters (shared)──▶ findings ──▶ summary
```

- A *reader* knows one harness's file format. Everything after it is harness-agnostic.
- Filters never look at `source.raw` or harness-specific tool names. They use only the
  fields below, in particular `op` on tool calls.
- A reader maps each tool call to an `op`: the call's shape in common terms (which
  command string, which file path). It does not parse shell commands or guess targets.
- Adding a harness = adding a reader. Filters and summary do not change.

## Readers — `host/dashboard/readers/<harness>.js`

```js
export default { harness: 'claude', read(text) /* → Item[] */ }
```

`host/dashboard/readers/index.js` exports `readers`, an object keyed by harness name.
Only `claude` exists now.

`read` never throws. A line that is not valid JSON gives an `other` item with
`type: 'invalid'`.

### Item

Common fields on every item:

| Field | Type | Meaning |
|---|---|---|
| `kind` | `'message' \| 'tool_call' \| 'tool_result' \| 'other'` | see spec table |
| `timestamp` | number \| null | event time |
| `cwd` | string \| null | event's working directory |
| `sidechain` | boolean | event belongs to a subagent transcript |
| `meta` | boolean | harness-injected, not typed by a person |
| `source` | `{ line, raw }` | 1-based line number, raw line text |

Per kind:

- `message`: `role` (`'user' \| 'assistant'`), `text`, `reasoning` (boolean).
- `tool_call`: `callId`, `name` (as the harness wrote it), `input` (as given), `op`.
- `tool_result`: `callId`, `output` (string; text blocks joined with `\n`), `isError`
  (boolean), `extra` (harness's structured result, e.g. Claude `toolUseResult`, or null),
  `taskId` (string \| null), `changedFiles` (absolute paths the harness reports as changed
  by this call, or null; Claude: `toolUseResult.bashEditDiff.files[].filePath`).
- `other`: `type` (event type, block type, or `'invalid'`).

### `op` on tool calls

| `op.type` | Other fields | Claude tools |
|---|---|---|
| `shell` | `command` (string), `background` (boolean) | `Bash` (`run_in_background` → `background`) |
| `file` | `path` (expression as given), `operation` (`read`/`update`/`write`) | `Read` → read; `Edit`, `MultiEdit`, `NotebookEdit` → update; `Write` → write |
| `task` | `kind` (`'subagent' \| 'watch'`), `label` | `Agent`, `Task` → subagent (label = `description`); `Monitor` → watch (label = `description`) |
| `stop_task` | `taskId` | `TaskStop` (`task_id` input) |
| `none` | — | anything else |

`taskId` on a `tool_result`: the id that a background-starting call reports in its output.
Claude forms: `(task <id>`, `with ID: <id>`, `agentId: <id>`; else null.

Task notifications: a user `message` whose text starts with `<task-notification>` gets
`meta: true` and an extra field `notification: { taskId, status }` from its `<task-id>`
and `<status>` tags.

A user message is `meta: true` also when the event has `isMeta`, or the text starts with
`<` (command and hook echoes).

## Shell parser — `host/dashboard/shell.js`

```js
parseShell(command, dir) /* → { commands: Command[] } */
// Command = { argv: string[], dir: string | null, redirects: { op: '>' | '>>' | '<', target }[],
//             heredoc: string | null }
```

- `dir` is the symbolic directory: the input `dir` changed by `cd` as in the spec's
  directory table; `null` = unknown. `cd` with no argument gives `'~'`. Relative `cd`
  targets are joined by string (`/r` + `cd a` → `/r/a`; `cd ..` → `/r` parent).
- Quotes are removed from `argv` and `target`. Heredoc bodies are in `heredoc`, never
  parsed as commands.
- Constructs listed as *Not handled* in the spec give no `Command` for the affected part.

## Path resolution — `host/dashboard/resolve.js`

```js
resolvePath(expression, dir, home) /* → string | null */
```

String rules only: `~` and `~/x` use `home`; absolute stays; relative joins `dir`;
`.`/`..` segments are normalized. Returns null when `dir` is needed and is null, or the
expression contains `*`, `?`, `[`, `$` or a backtick.

## Filters — `host/dashboard/filters/<name>.js`

```js
export default { name, analyze(items, { home }) /* → Finding[] */ }
```

Every finding has `line` (the `source.line` of the item it came from) and `timestamp`.
Filters do not import each other. `host/dashboard/filters/index.js` exports the list.

| `name` | Finding fields |
|---|---|
| `prompts` | — (one per user `message` that is not `meta` and not `sidechain`) |
| `files` | `path` (resolved, or null), `expression`, `dir`, `operation`, `evidence` |
| `pushes` | `remote`, `branch`, `tag`, `force`, `delete`, `status`, `evidence`, `commit`, `dir` |
| `tasks` | `taskId`, `kind` (`subagent`/`bash`/`watch`), `label`, `startedAt`, `endedAt`, `endReason` |

- `files` and `pushes`: values and rules from the spec tables. Unknown values are null.
  `files` for `op.type === 'file'` uses `evidence: 'declared'` and `dir` = item `cwd`;
  each `changedFiles` entry gives `operation: 'write'`, `evidence: 'reported'`.
- `pushes.status`: `attempted`, `succeeded`, `rejected`, `up_to_date`, `dry_run`.
  `evidence` is `inferred`, or `reported` when the tool result set the status.
- `tasks`: started by a `task` op or a `shell` op with `background: true` (label = the
  command), once its result has a `taskId`. Ended by a `stop_task` op for that id
  (`endReason: 'stopped'`) or a notification with that id (`endReason` = its status).
  Not ended → `endedAt: null`, `endReason: null`.

## Summary — `host/dashboard/summary.js`

```js
summarize(items, { id, harness, home, now }) /* → SessionSummary */
activity(items) /* → [hourStart, count][] */
```

`SessionSummary`:

| Field | Meaning |
|---|---|
| `id`, `harness` | as passed |
| `cwd` | first non-null item `cwd` |
| `title` | text of the last `ai-title` event, else first prompt cut to 80 chars, else `''` |
| `startedAt`, `lastAt` | first and last item timestamps |
| `prompts` | timestamps from the `prompts` filter |
| `files`, `pushes`, `tasks` | that filter's findings |
| `dirs` | `[{ dir, lastAt }]`: directory of each `files` finding with operation not `read`/`unknown` (`dir` of the resolved path; `null` when unresolved), latest first, `null` last |
| `running` | `tasks` with `endedAt === null` and session `lastAt` within 30 min of `now` |

For `title`, the Claude reader emits `ai-title` events as `other` items with `type:
'ai-title'` and an extra `text` field (the event's `aiTitle`).

`activity`: prompt counts per hour, `hourStart` = timestamp floored to a whole UTC hour,
ascending, zero-count hours omitted.

## Index — `host/dashboard/index.js`

```js
createIndex({ projectsDir, home, now = Date.now }) /* → { summaries(query) } */
summaries({ since, ids }) /* → Promise<SessionSummariesResponse> */
```

Scans `<projectsDir>/<project>/<id>.jsonl` (Claude layout). Results are cached per file
by mtime, so repeated calls re-read only changed files.

`SessionSummariesResponse` — body of `GET /api/session_summaries?since=<ms>&ids=<a,b>`:

```js
{
  activity: [{ id, title, cwd, lastAt, hours: [[hourStart, count], ...] }], // every session
  sessions: SessionSummary[],  // lastAt >= since, plus every id in ids
}
```

`activity` is small and covers the whole year row. Full summaries are sent only for the
shown window and for chats the client asks for by id.

## Harness status — `GET /api/harness_status`

```js
{
  hostStartedAt,
  login: { ok, label },                     // from accountInfo(): label = email or provider
  limits: [{ name, used, resetsAt }] | null, // used 0..1; from the SDK usage call; null when unavailable
  mcps: [{ name, state, error }],           // state: connected | failed | needs auth | pending | disabled
}
```

Source: Agent SDK `Query` methods `accountInfo()`, `mcpServerStatus()`,
`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })`.
Limit names: `five_hour` → `5h`, `seven_day` → `week`, other windows keep their key.
Inputs have the SDK shapes: `account` = `AccountInfo`; `mcps` = `McpServerStatus[]`
(`name`, `status`, `error`); `usage` = `{ rate_limits_available, rate_limits: { <window>:
{ utilization /* 0–100 */, resets_at /* ISO string */ } } }`. `rate_limits_available:
false` or `rate_limits: null` → `limits: null`.
Entries without `utilization` or `resets_at` are skipped; no entries left → `limits: null`.
`limits` keep the SDK's key order; `resetsAt` is epoch ms. MCP `error` is null when absent.
A failed SDK call gives null `account`, `[]` for `mcps`, null `usage`. Re-polling asks only
`mcpServerStatus`.
`used` = `utilization / 100`. MCP `needs-auth` → `needs auth`; while any server is
`pending`, the status is asked again (every 0.5 s, up to 10 s).
`login.ok` = account has `email` or `apiProvider`; `label` = `email`, else `apiProvider`, else
`not logged in`.
Code: `host/dashboard/status.js` exports `toHarnessStatus({ hostStartedAt, account, mcps,
usage })` (pure) and `fetchHarnessStatus({ hostStartedAt, queryFn, waitMs, stepMs })`.

## Decisions

Points the sections above leave open, fixed here.

- `read`: blank lines are skipped. They do not give `invalid` items.
- `meta` comes from `isMeta` on every item kind. The `<` prefix rule and the notification
  rule apply to user messages only.
- A task's `line`, `timestamp` and `startedAt` come from its call, not its result.
  A result with `toolUseResult.status === 'completed'` (a call that finished in the
  foreground) has `taskId: null`.
- A notification without `<status>` ends nothing.
- Shell redirects and `tee` to paths under `/dev/` give no file finding.
- A file finding from a file tool keeps `evidence: 'declared'` even when its path is null.
- `title`: `slice(0, 80)` of the first prompt, no ellipsis.
- `startedAt`/`lastAt` ignore null timestamps.
- `dirs`: one entry per directory, with that directory's latest time.
- `running`: `now - lastAt <= 30 min`.
- `summarize` takes `now` as a number. `createIndex` takes it as a function.
- `summaries`: `ids` is an array. Without `since`, `sessions` holds only the given ids.
- `filters/index.js` exports the list as `filters` and as default.
