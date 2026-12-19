# Dashboard

Full-screen page that shows where work was done on a host.

General UI principles
- show, don't tell
- do not narrate what is shown.
- no redundancy
- no 1-px extra scrollbars
- color-coding should be carried through UI, consistent for a colored item.
- different kinds of information get different sections.

## UI

Layout: displays in main chat area, not covering the sidebar.

Information to display:
- Login status, MCPs active, host uptime, limits.
- A timeline of chats worked with
- Active subagents or background programs/watches


Requirements
- MCP UI/UX should support lists that are 50 items or more. Expect many to have errors and not
  clutter UI.
- Both mobile and desktop screens are fully functional.
- Hovering on any relative or approximate time produces a tooltip with exact date/time
- long file names handled gracefully
- Follows visual style of the rest of the app

### Timeline

Two rows:
- last year with days (commit-stat style)
- last 7 days with hours

Click on day - 7-day plot focuses on that week.

Last 7 days bar chart binned per 4hours: count of users prompts. 12am-8am are shaded. stacked per
chat. Click on section of bar - the chat from chat list is *focused*


Provision for future: agents messages, git commits, lines written (choose what to display).

### Chat list

List of chats, grouped by project (workdir).
Click focuses a chat.
Chat title: name given by user (codette rename, then harness rename e.g. `/rename`), else
harness-generated title, else first prompt.

Focused: 
- expand lists directories worked, sorted by recency and last-touched display.
- highlight the chat's data in all timelines



## Data

Dashboard can already use apps session list as initial index.

Server supports new APIs specifically for this module:
- Client/Server GET `api/session_summaries`, needs auth
- Server/Host event `session_summary`
- Client/Server GET `api/harness_status`, needs auth
- Server/Host event `harness_status`

On host code, this is handled by a separate module. The `jsonl` of a session is passed through
filters that extract info. Filters are defined in a modular way and support extracting info like
- Files modified
- Git repos/branches pushed to

### Filter practices

Terms. *Event* and *content block* are used as in [`claude-jsonl.md`](claude-jsonl.md):
an event is one `jsonl` line; a `user` or `assistant` event holds content blocks.
- *Transcript* — the items read from one session's `jsonl`, in file order.
- *Item* — one unit the reader outputs. Every item has: kind, source, `timestamp` and
  `cwd` (from the event envelope, when present). The reader handles session `jsonl` only;
  stream-only events (`system`, `result`) never appear there.

  | Event | Content | Item | Item fields |
  |-------|---------|------|-------------|
  | `user` | `message.content` is a string | message | role `user`, text |
  | `user` | `text` block | message | role `user`, text |
  | `user` | `tool_result` block | tool result | call id (`tool_use_id`), output (`content`), error flag (`is_error`), `toolUseResult` if the event has it |
  | `assistant` | `text` block | message | role `assistant`, text |
  | `assistant` | `thinking` block | message | role `assistant`, text, marked as reasoning |
  | `assistant` | `tool_use` block | tool call | call id (`id`), tool name, input |
  | `user` / `assistant` | any other block, e.g. `image` | other | block type |
  | `queue-operation`, `attachment`, `ai-title`, `last-prompt`, `progress`, any unknown type | — | other | event type |

  One event with several blocks gives several items, in block order. *Other* items are kept,
  not dropped, so a later filter can use them. The reader never interprets a tool input or
  output; e.g. a Bash command stays a string.
- *Source* — an item's line number and the raw JSON it came from. Every item keeps it.
- *Filter* — code that reads a transcript and returns findings of one type. An object with
  a `name` and `analyze(transcript)`.
- *Finding* — one fact a filter extracts, e.g. one file operation or one push.
- *Expression* — the target as written in the tool input, e.g. `out.txt`, `$F`, `*.log`.
- *Symbolic directory* — the working directory as the transcript describes it, e.g. `~/x`
  after `cd ~/x`, before `~` is replaced by a real home path.
- *Resolve* — turn an expression and its symbolic directory into an absolute path, using
  string rules only.

Parsing:
- The reader only converts events into items. It does not interpret tool inputs (e.g.
  shell commands).
- Filters do not depend on each other. There is no filter registry.
- File and push filters use one shared shell parser for commands, argument boundaries, and
  working directory. So two filters cannot disagree about where a command ran.
- A filter keeps the expression and symbolic directory. Resolving is a separate step and
  never reads the filesystem.

Methods:
- Never execute commands from history.
- Each finding states its *evidence*, i.e. how it is known:
  - `declared` — from a tool call input (e.g. Edit, Write).
  - `reported` — from a tool result.
  - `inferred` — from parsing a shell command.
  - `unresolved` — a file operation was detected but its target cannot be computed.

  A finding describes intended action, not proven success.
- A file finding's *operation* is one of: `create`, `read`, `update`, `delete`, `write`
  (create or update, not known which), `unknown`.
- A push finding's *status* is one of:
  - `succeeded` / `rejected` / `up_to_date` — git's own output is in the tool result.
  - `attempted` — the command was found, but no git output confirms the outcome.
  - `dry_run` — the command had `--dry-run`.
- Unknown stays unknown: keep the expression, never guess a path or branch. No findings
  does not mean nothing was touched.
- Each filter has a *contract*: a document with its intent, rules, limits, and required
  tests. Tests are generated from the rule's dimensions (e.g. directory form × scope ×
  home), not written one per bug.

#### Shell parsing

The shared shell parser reads a Bash tool call's `command` string. It splits it into
commands and tracks the working directory per command. It never runs anything. Examples
below assume the tool call's `cwd` is `/r`.

Directory tracking:

| Command | Directory used for `B` |
|---------|------------------------|
| `cd a; B` | `/r/a` |
| `cd a && B` | `/r/a` |
| `cd a \|\| B` | `/r` (B runs only if `cd` failed) |
| `(cd a; X); B` | `/r` (subshell change does not leak) |
| `cd a & B` | `/r` (background list does not leak) |
| `cd a; cd -; B` | `/r` |
| `cd; B` | `~` (symbolic; resolved later) |
| `source x; B`, `eval x; B`, `B` inside `if`/`for` | unknown |

Pipeline stages (`A | B`) each get their own copy of the directory. An unknown directory
keeps the finding, with no concrete path.

File findings (path, operation, evidence):

| Input | Findings |
|-------|----------|
| Read tool, `file_path: f` | `/r/f`, `read`, `declared` |
| Edit / NotebookEdit tool on `f` | `/r/f`, `update`, `declared` |
| Write tool on `f` | `/r/f`, `write`, `declared` |
| Bash tool result whose `toolUseResult` lists changed files (`bashEditDiff`) | each file, `write`, `reported` |
| `cat f` | `/r/f`, `read`, `inferred` |
| `grep p f` | `/r/f`, `read` (`p` is the pattern, not a file) |
| `grep -f pats f` | `/r/pats`, `read`; `/r/f`, `read` |
| `cd a; sed -e 's/x/y/' f` | `/r/a/f`, `read` |
| `sed -i 's/x/y/' f` | `/r/f`, `read`; `/r/f`, `update` |
| `echo x > f`, `echo x >> f`, `tee f` | `/r/f`, `write` |
| `cat f \| tee g` | `/r/f`, `read`; `/r/g`, `write` |
| `rm f` | `/r/f`, `delete` (recursive `rm -r` not handled) |
| Python heredoc or `python -c`: `open('f', 'w')`, `Path('f').write_text(...)` | `/r/f`, `write` |
| Python: `open('f', 'x')` | `/r/f`, `create` |
| Python: `open('f', 'r+')` | `/r/f`, `read`; `/r/f`, `update` |
| Python: `Path('f').unlink()`, `os.remove('f')` | `/r/f`, `delete` |
| `echo x > *.txt`, `Path(name()).write_text(...)` | no path, `write`, `unresolved`; expression kept |
| `python3 script.py`, `ssh h 'echo x > f'` | no path, `unknown`, `unresolved` |
| `echo hello` | none |

Shell findings have evidence `inferred` unless marked otherwise. Sed and grep options follow
GNU syntax; an option the parser does not know gives no finding rather than a guessed file.

Push findings (remote, branch, status):

| Input | Findings |
|-------|----------|
| `git push o b` | `o`, `b`, `attempted` |
| `git -C ../x push o HEAD:refs/heads/b` | `o`, `b`; directory `/x` |
| `git push o b1 +b2:c` | two findings: `b1`; `c` with force |
| `git push --force-with-lease o b` | `o`, `b`, force |
| `git push` | remote and branch unknown (config is not read) |
| `git push --dry-run o b` | `dry_run` |
| `git push --delete o b` | `b`, marked delete |
| `git push o tag v1` | tag, no branch |
| `glab mr create --source-branch b` with `--fill` or `--push` | `b`, `attempted` |
| `glab mr list`, `echo "git push o b"`, push text inside a heredoc | none |
| tool result contains git's row `abc..def  b -> b` | that finding becomes `succeeded`, evidence `reported`, commit `def` |
| tool result contains git's rejected row | `rejected` |

Output sets status only if the push is the only command in the tool call (`cd` before it
allowed). Else output can not be attributed: status stays `attempted`.
A status row that matches several pushes is not assigned to any of them.

Not handled: shell functions, command substitution `$(...)`, external scripts, unquoted
variables that split or glob, recursive `grep -r`, and commands run on other hosts.


## UX

### Entry and exit

- Entry: logo becomes the button. (on hover display open dashboard tooltip)
- Close: `×` or same button returns to the session that was open before.


---

## Relation to other work

- TODO #8 "Workspaces" (sidebar grouping by `cwd`) overlaps. **Open:** whether
  the dashboard replaces it.
