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
parseShell(command, dir) /* → { commands: Command[], skipped: number } */
// Command = { argv: string[], dir: string | null, redirects: { op: '>' | '>>' | '<', target }[],
//             heredoc: string | null }
```

- `dir` is the symbolic directory: the input `dir` changed by `cd` as in the spec's
  directory table; `null` = unknown. `cd` with no argument gives `'~'`. Relative `cd`
  targets are joined by string (`/r` + `cd a` → `/r/a`; `cd ..` → `/r` parent).
- Quotes are removed from `argv` and `target`. Heredoc bodies are in `heredoc`, never
  parsed as commands.
- Constructs listed as *Not handled* in the spec give no `Command` for the affected part.
  `skipped` counts the parts of the line that gave no `Command` (unsupported constructs,
  bare assignments like `x=1`, an unparsed tail). 0 means every part became a `Command`.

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
| `title` | text of the last `custom-title` event, else of the last `ai-title` event, else first prompt cut to 80 chars, else `''` |
| `startedAt`, `lastAt` | first and last item timestamps |
| `prompts` | timestamps from the `prompts` filter |
| `files`, `pushes`, `tasks` | that filter's findings |
| `dirs` | `[{ dir, lastAt }]`: directory of each `files` finding with operation not `read`/`unknown` (`dir` of the resolved path; `null` when unresolved), latest first, `null` last |
| `running` | `tasks` with `endedAt === null` and session `lastAt` within 30 min of `now` |

For `title`, the Claude reader emits `ai-title` and `custom-title` events as `other` items
with that `type` and an extra `text` field (the event's `aiTitle` / `customTitle`).
`custom-title` is the user's rename (`/rename`). The client puts codette's own session name
before `title`.

`activity`: prompt counts per hour, `hourStart` = timestamp floored to a whole UTC hour,
ascending, zero-count hours omitted.

## Index — `host/dashboard/index.js`

```js
createIndex({ projectsDir, home, now = Date.now }) /* → { summaries(query) } */
summaries({ since, until, ids }) /* → Promise<SessionSummariesResponse> */
```

Scans `<projectsDir>/<project>/<id>.jsonl` (Claude layout). Results are cached per file
by mtime, so repeated calls re-read only changed files.

`SessionSummariesResponse` — body of `GET /api/session_summaries?since=<ms>&until=<ms>&ids=<a,b>`:

```js
{
  activity: [{ id, title, cwd, lastAt, hours: [[hourStart, count], ...] }], // every session
  sessions: SessionSummary[],  // active in [since, until), plus every id in ids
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

## Invariants

Tests state these properties and check them on generated inputs (seeded, reproducible).
The spec tables stay as examples; new tests are invariants, not more examples.
`dir(B, c)` = the `dir` of the command `B` when parsing command line `c` from `/r`.
`X`, `Y` range over generated commands; `N` over neutral commands (no `cd`, `pushd`,
`popd`, `source`, `.`, `eval`, control flow).

Reader
- R1 `read` never throws, for any string.
- R2 Line locality: `read(a + '\n' + b)` equals `read(a)` followed by `read(b)` with `b`'s
  `source.line` shifted by the line count of `a`.
- R3 Every item's `source.raw` is exactly line `source.line` of the input.

Shell parser
- S1 `parseShell` never throws, for any string.
- S2 Isolation: `cd` inside a subshell, a pipeline stage, or a background command never
  changes later commands: `dir(B, P + '; (X); B') = dir(B, P + '; X | Y; B') =
  dir(B, P + '; X & B') = dir(B, P + '; B')`, where `X` and `Y` may contain `cd`.
- S3 Neutral prefix: `dir(B, N + '; ' + c) = dir(B, c)`.
- S4 Unknown absorbs: once a command's `dir` is null, every later command in the same list
  has `dir` null, until a `cd` whose target does not depend on the current directory
  (absolute path, `~`, `~/x`, or no argument). `cd -` does not end it.
- S5 Quoted data is not code: replacing a heredoc body or a single-quoted argument by any
  other text changes no command except in that argument or `heredoc` field.

Filters
- F1 Every file finding's `path` is null or equals `resolvePath(expression, dir, home)`.
- F2 Appending an unrelated tool call (any `op`) and its result never changes the findings
  of earlier calls. A push whose tool call has any other command (besides `cd`) stays
  `attempted` or `dry_run`, whatever the output.
- F3 A status row assigns a status to at most one push. A `--dry-run` push is always
  `dry_run`. `succeeded`, `rejected`, `up_to_date` imply `evidence: 'reported'`.
- F4 Tasks: each `taskId` appears at most once; `endedAt` is null exactly when `endReason`
  is null; appending more end events for an ended task never changes it.

Summary and index
- M1 `activity` hour counts sum to `prompts.length`; each prompt is in exactly one hour.
  Prompts with a null timestamp are left out of both.
- M2 `running` ⊆ tasks with `endedAt === null`; `running` is empty when
  `now - lastAt > 30 min`.
- M3 Appending a `custom-title` event makes `title` equal to its text.
- I1 `summaries` gives the same result as summarizing each file fresh, for any sequence of
  file creations, changes, deletions and calls (cold, warm, concurrent).
- I2 An unreadable or vanished file never changes other sessions' results.
- I3 Concurrent calls read each changed file once.

API
- A1 Every dashboard route without a valid JWT sends no RPC and answers 401, or 503 when
  the claimed user has no connected host (the token cannot be verified without the host's
  key).
- A2 With e2e on, decrypting the relayed response gives exactly the host handler's result.
- A3 `sessions` ⊆ sessions active in `[since, until)` ∪ `ids`.

Client model
- C1 Adding a chat that starts after all others changes no existing color.
- C2 Two chats with the same non-grey color are ≥ 7 days apart.
- C3 Each prompt inside the shown week is counted in exactly one bin of the seven-day chart.

## Decisions

Points the sections above leave open, fixed here.

- `read`: blank lines are skipped. They do not give `invalid` items.
- `meta` comes from `isMeta` on every item kind. The `<` prefix rule and the notification
  rule apply to user messages only.
- A task's `line`, `timestamp` and `startedAt` come from its call, not its result.
  A result with `toolUseResult.status === 'completed'` (a call that finished in the
  foreground) has `taskId: null`.
- A `queue-operation` event with `operation: 'enqueue'` whose `content` starts with
  `<task-notification>` gives its `other` item the same `notification` field (Claude queues
  notifications that arrive while it is busy). The `tasks` filter reads `notification` on
  any item kind.
- A notification without `<status>` ends nothing, except: an `<event>` whose text starts
  with `[Monitor expired` gives `status: 'expired'`. The Claude reader sets this.
- Shell redirects and `tee` to paths under `/dev/` give no file finding.
- A file finding from a file tool keeps `evidence: 'declared'` even when its path is null.
- `title`: `slice(0, 80)` of the first prompt, no ellipsis.
- `startedAt`/`lastAt` ignore null timestamps.
- `dirs`: one entry per directory, with that directory's latest time.
- `running`: `now - lastAt <= 30 min`.
- `summarize` takes `now` as a number. `createIndex` takes it as a function.
- `summaries`: `ids` is an array. Without `since`, `sessions` holds only the given ids.
- `filters/index.js` exports the list as `filters` and as default.

## Client model — `client/src/lib/dashboard/model.js`

Pure functions used by the dashboard UI. No DOM, no network. Times are epoch ms.
Calendar values (days, weeks, 4-hour bins, labels) use the local time zone and the
default locale; tests should compare locale strings with the same `Intl` call or run
with a fixed `TZ` and locale. Sorts are stable: equal keys keep input order.

### Constants

| Name | Value |
|---|---|
| `HOUR`, `DAY` | `3600000`, `86400000` |
| `BIN_HOURS`, `NBINS` | `4`, `42` (7 days × 6 bins) |
| `SLOTS` | `8` (chart colors `--s1`..`--s8`) |
| `NIGHT_END_HOUR` | `8` |
| `OP_MARK` | `{ create: 'A', update: 'M', write: 'W', delete: 'D' }` |
| `TASK_KIND` | `{ subagent: 'agent', bash: 'cmd', watch: 'watch' }` |
| `MCP_STATES` | `['failed', 'needs auth', 'pending', 'connected', 'disabled']` (display order) |
| `MCP_DOT` | `{ connected: 'idle', 'needs auth': 'warn', pending: 'pending', failed: 'err', disabled: 'off' }` |

### Colors

`slotColor(slot)` → `'var(--s<slot>)'` for a truthy slot, else `'var(--s-other)'`.

`activitySpans(activity)` → `[{ id, start, end }]`, one per `activity` entry, same
order. `end = lastAt`. `start = min(first, lastAt)` where `first` is `hours[0][0]`, or
`lastAt` when `hours` is empty or missing.

`assignColors(chats, { slots = 8, gap = 7 * DAY } = {})` → `Map<id, slot>`, slot in
`1..slots`.
- Input `chats: [{ id, start, end }]`.
- Chats are processed oldest first: `start` ascending, ties by `id` ascending (string
  comparison).
- A slot is free for chat `c` when it was never used, or its last holder's
  `end <= c.start - gap`.
- Among free slots, take the one whose last holder ended earliest; never-used slots
  count as ended at `-Infinity`. Ties go to the lowest slot. The chat becomes the
  slot's holder.
- No free slot → the chat has no entry (shown as `var(--s-other)`).
- Consequences: two chats with the same slot are at least `gap` apart, so a window
  shorter than `gap` never shows one color twice. Adding a chat whose `start` is after
  every existing `start` never changes existing entries.

### Time formatting

`relTime(ts, now)`: `s = max(0, (now - ts) / 1000)`.
- `s < 60` → `'now'`
- `s < 3600` → `` `${Math.round(s / 60)}m ago` ``
- `s < 86400` → `` `${Math.round(s / 3600)}h ago` ``
- else → `` `${Math.round(s / 86400)}d ago` ``

`relUntil(ts, now)`: `s = max(0, (ts - now) / 1000)`.
- `s < 3600` → `` `in ${max(1, Math.round(s / 60))}m` ``
- `s < 86400` → `` `in ${Math.round(s / 3600)}h` ``
- else → `` `in ${Math.round(s / 86400)}d` ``

`exactTime(ts)` → `new Date(ts).toLocaleString()`.

`uptime(ms)`: `m = max(0, floor(ms / 60000))`, `d = floor(m / 1440)`,
`h = floor((m % 1440) / 60)`. `d > 0` → `'<d>d <h>h'`; else `h > 0` → `'<h>h <m % 60>m'`;
else `'<m>m'`. Examples: `'2d 4h'`, `'3h 5m'`, `'0m'`.

`plural(k, one, many = one + 's')` → `` `${k} ${k === 1 ? one : many}` ``.

`fullDate(t)` → `toLocaleDateString(undefined, { dateStyle: 'full' })`.
`weekday(t)` → `toLocaleDateString(undefined, { weekday: 'short' })`.
`rangeLabel(t0, t1)` → `` `${f(t0)} – ${f(t1 - 1)}` `` with
`f = toLocaleDateString(undefined, { month: 'short', day: 'numeric' })` (en dash with
spaces). `t1` is exclusive.
`binLabel(edges, i)` → `` `${A} – ${B}` `` with
`A = new Date(edges[i]).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })`
and `B = new Date(edges[i + 1]).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })`.
In en-US: `'Fri, Dec 19, 4:00 PM – 8:00 PM'`.

### Calendar

`dayStart(t)` → local midnight of the day containing `t`.
`weekStartOf(t)` → local Sunday 00:00 of the week containing `t`.
`isNight(binStart)` → local hour of `binStart` `< 8`.
`isMidnight(t)` → local hour `0` and minute `0`.

### Year row

`yearLevel(k, max)` → `0` when `k <= 0`, else
`min(4, 1 + floor((k - 1) / max(1, max) * 4))`.

`yearGrid(activity, now)` → `{ start, weeks, max, months, days }`.
- `today = dayStart(now)`. `start` = `today` minus `364 + today's weekday` days: the
  Sunday that starts the first column.
- `days`: one entry per local day from `start` to `today` inclusive, in order:
  `{ t, col, row, week, total, level, chats }`.
  - `t` = local midnight; `col = floor(index / 7)`; `row` = weekday (0 = Sunday);
    `week = weekStartOf(t)`.
  - `chats`: `[[id, count]]`, the summed `activity[].hours` counts whose local day is
    `t`, count descending (ties: first seen first). Hours before `start` and zero counts
    are skipped.
  - `total` = sum of `chats` counts; `level = yearLevel(total, max)`.
- `max` = `max(1, largest total)`.
- `weeks` = last day's `col + 1`.
- `months`: for each day whose date is the 1st, in order,
  `{ col, label: toLocaleDateString(undefined, { month: 'short' }) }`.

`yearSelectedCol(grid, weekStart)` → `grid.weeks - 1` when `weekStart` is null or
undefined; else the `col` of the first day with `week === weekStart`; none → `null`.

### Seven-day chart

`weekEdges(weekStart, now)` → `NBINS + 1` ascending bin edges.
- `weekStart` null/undefined: `cur` = `now` floored to a local hour divisible by 4
  (minutes, seconds, ms zero). The first edge is `cur` moved back `4 × 41` hours.
- Otherwise the first edge is `weekStart`.
- Edge `i` = the first edge plus `4 × i` hours of local wall-clock time (via
  `setHours`), so a daylight-saving change gives one 3- or 5-hour bin. The last bin
  holds `cur` in the default case.

`binIndex(t, edges)` → `i` with `edges[i] <= t < edges[i + 1]`; `-1` when
`t < edges[0]` or `t >= edges[last]`.

`weekBins(chats, edges, colors)` → `{ bins, max, chats }`.
- Input `chats: [{ id, lastAt, times }]` (`times` = event timestamps, may be missing);
  `colors`: the `assignColors` map.
- Stack order: chats with an entry in `colors` first, then the rest; inside each group
  `lastAt` descending.
- `bins`: `edges.length - 1` arrays. Each holds `{ id, k }` (`k` = events of that chat
  in the bin, `k > 0`), in stack order (first = bottom).
- Output `chats`: ids with at least one event in range, in stack order.
- `max` = `max(1, largest per-bin sum of k)`.

### Loaded ranges

A range is `[since, until]` meaning the half-open interval `[since, until)`;
`until = Infinity` means no upper bound. A range with `until <= since` is empty.

`addRange(ranges, range)` → new array (inputs not mutated): all non-empty ranges of
`ranges` plus `range`, sorted by `since`, with ranges that overlap or touch
(`next.since <= previous.until`) merged into one. Example:
`addRange([[0, 10]], [10, 20])` → `[[0, 20]]`; `addRange([[0, 10]], [11, 20])` →
`[[0, 10], [11, 20]]`.

`rangeCovered(ranges, [since, until])` → `true` when the range is empty, or one range of
the merged `ranges` has `start <= since` and `until <= end`; else `false`. Example:
`rangeCovered([[0, 10], [10, 20]], [5, 15])` → `true`;
`rangeCovered([[0, 10]], [5, Infinity])` → `false`.

### Chats

`chatIndex(activity = [], summaries = new Map(), appSessions = [])` →
`[{ id, title, cwd, lastAt, agentState }]`, one per id. Order: first appearance across
`activity`, then `summaries.values()`, then `appSessions`. Defaults:
`title ''`, `cwd null`, `lastAt 0`, `agentState null`. Merge rules, applied in that
source order:
- `activity` entry: `title = a.title || ''`, `cwd = a.cwd ?? null`,
  `lastAt = a.lastAt ?? 0`.
- summary: `title = s.title || previous title || ''`, `cwd = previous cwd ?? s.cwd ?? null`,
  `lastAt = max(previous, s.lastAt ?? 0)`.
- app session (`{ id, name, title, cwd, ts, agentState }`):
  `title = name || previous title || s.title || ''`,
  `cwd = previous cwd ?? s.cwd ?? null`, `lastAt = max(previous, ts ?? 0)`,
  `agentState = s.agentState ?? null`.
- An empty final title becomes `id.slice(0, 8)`.

`groupByCwd(chats)` → `[{ cwd, lastAt, chats }]`. One group per distinct `cwd`
(`null` is its own group). Inside a group, `lastAt` descending. Group `lastAt` = its
first chat's `lastAt`. Groups sorted by `lastAt` descending.

### Summary facts

Input `s` is a `SessionSummary` (contract above). Missing `files`, `pushes`, `dirs`
count as empty.

`modifiedFiles(s)` → `files` whose `operation` is a key of `OP_MARK` (excludes `read`,
`unknown`).

`facts(s)` → `{ files, pushes }`: `files` = number of distinct `path ?? expression`
among `modifiedFiles(s)`; `pushes` = number of pushes with `status === 'succeeded'`.

`factsText(s)` → `` `${plural(files, 'file')} · ${plural(pushes, 'push', 'pushes')}` ``,
e.g. `'1 file · 0 pushes'`.

`dirGroups(s)` → `[{ dir, lastAt, count, ops, list }]` from `modifiedFiles(s)`.
- Group key `dir`: the text of `path` before its last `/` (`'/'` when that is empty or
  there is no `/`); `null` when `path` is null.
- `lastAt`: the `lastAt` of the `s.dirs` entry with the same `dir`; without one, the
  largest file `timestamp` in the group, or `null` if none is set.
- `count`: distinct `path ?? expression` in the group.
- `ops`: distinct `OP_MARK` letters in first-seen order, joined (e.g. `'AM'`).
- `list`: one line per file, in input order, `` `${OP_MARK[op]} ${path ?? expression}` ``,
  joined with `'\n'`.
- Order: `dir === null` last; otherwise `lastAt` descending (`null` as 0).

`pushTarget(p)` → `` `${remote ?? '?'} → ${branch ?? (tag ? 'tag ' + tag : '?')}` ``,
e.g. `'origin → main'`, `'? → ?'`, `'origin → tag v1'`.

`pushStatus(p)` → `status` with every `_` replaced by a space (`'up to date'`,
`'dry run'`).

### Running tasks

`runningTasks(summaries)` (any iterable of summaries) → every `running` task as
`{ ...task, chatId: summary.id }`, sorted by `startedAt` descending (missing as 0).

### Harness status

`mcpCounts(mcps)` → object with every `MCP_STATES` key (0 when absent) plus a key for
any other state seen; value = number of servers in that state.

`mcpVisible(mcps, state, filter)` → servers where `state === 'all'` or `m.state ===
state`, and `m.name` contains `filter` case-insensitively; sorted by the state's index
in `MCP_STATES` (unknown states last), then `name.localeCompare`.

`mcpStateLabel(state)` → `'need auth'` for `'needs auth'`, else `state` unchanged.

Fixes after review:
- A session is *active in `[since, until)`* when `lastAt >= since` and `startedAt < until`.
  Missing `until` = no upper bound. The route treats an empty, blank or non-numeric
  `since` / `until` as missing.
- The index reads files with async I/O, one file at a time, so other host work runs in
  between. Concurrent calls share in-flight reads. A deleted file leaves the cache.
- `fetchHarnessStatus`: the SDK calls run in parallel; each gets at most `waitMs`; one that
  does not answer in time counts as failed. The query is always aborted.
- The tool result sets push status only when the push is the call's only command, after
  any `cd` commands. Otherwise the output cannot be attributed, and the status stays
  `attempted` (or `dry_run`).
- A user message whose text starts with `[Request interrupted` is `meta`.
- `source.raw` is the line as split on `\n` (a trailing `\r` stays).
- A content block whose `text` is not a string is read as `''`.
