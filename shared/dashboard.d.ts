// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Dashboard data model, shared by host and client. Rules: doc/dashboard.contract.md.
// Times are epoch milliseconds.

// ── Items: harness-neutral transcript units ──────────────────────────────────

export interface ItemBase {
  timestamp: number | null;
  cwd: string | null;
  /** Event belongs to a subagent transcript. */
  sidechain: boolean;
  /** Harness-injected, not typed by a person. */
  meta: boolean;
  source: { line: number; raw: string };
  /** Set on task notifications (user messages and queued notifications). */
  notification?: TaskNotification;
}

export interface TaskNotification {
  taskId: string;
  status: string | null;
}

export interface MessageItem extends ItemBase {
  kind: 'message';
  role: 'user' | 'assistant';
  text: string;
  reasoning: boolean;
}

export interface ToolCallItem extends ItemBase {
  kind: 'tool_call';
  callId: string;
  /** As the harness wrote it. Filters must not read it. */
  name: string;
  input: unknown;
  op: Op;
}

export interface ToolResultItem extends ItemBase {
  kind: 'tool_result';
  callId: string;
  output: string;
  isError: boolean;
  /** Harness-specific structured result. Filters must not read it. */
  extra: unknown;
  taskId: string | null;
  changedFiles: string[] | null;
}

export interface OtherItem extends ItemBase {
  kind: 'other';
  /** Event type, block type, or 'invalid'. */
  type: string;
  /** For 'ai-title' and 'custom-title'. */
  text?: string;
}

export type Item = MessageItem | ToolCallItem | ToolResultItem | OtherItem;

/** A tool call's shape in common terms. */
export type Op =
  | { type: 'shell'; command: string; background: boolean }
  | { type: 'file'; path: string; operation: 'read' | 'update' | 'write' }
  | { type: 'task'; kind: 'subagent' | 'watch'; label: string }
  | { type: 'stop_task'; taskId: string }
  | { type: 'none' };

export interface Reader {
  harness: string;
  read(text: string): Item[];
}

// ── Findings ────────────────────────────────────────────────────────────────

export interface FindingBase {
  line: number;
  timestamp: number | null;
}

export type FileOperation = 'create' | 'read' | 'update' | 'write' | 'delete' | 'unknown';
export type Evidence = 'declared' | 'reported' | 'inferred' | 'unresolved';

export interface PromptFinding extends FindingBase {}

export interface FileFinding extends FindingBase {
  /** Resolved absolute path, or null. */
  path: string | null;
  expression: string;
  /** Symbolic directory, or null when unknown. */
  dir: string | null;
  operation: FileOperation;
  evidence: Evidence;
}

export type PushStatus = 'attempted' | 'succeeded' | 'rejected' | 'up_to_date' | 'dry_run';

export interface PushFinding extends FindingBase {
  remote: string | null;
  branch: string | null;
  tag: string | null;
  force: boolean;
  delete: boolean;
  status: PushStatus;
  evidence: 'inferred' | 'reported';
  commit: string | null;
  dir: string | null;
}

export interface TaskFinding extends FindingBase {
  taskId: string;
  kind: 'subagent' | 'bash' | 'watch';
  label: string;
  startedAt: number | null;
  endedAt: number | null;
  endReason: string | null;
}

export interface Filter<F extends FindingBase> {
  name: string;
  analyze(items: Item[], ctx: { home: string }): F[];
}

// ── Summary and API responses ───────────────────────────────────────────────

export interface SessionSummary {
  id: string;
  harness: string;
  cwd: string | null;
  title: string;
  startedAt: number | null;
  lastAt: number | null;
  /** Prompt timestamps, ascending, nulls left out. */
  prompts: number[];
  files: FileFinding[];
  pushes: PushFinding[];
  tasks: TaskFinding[];
  /** Set by the index per request, not by summarize. */
  running: TaskFinding[];
}

export interface ActivityEntry {
  id: string;
  title: string;
  cwd: string | null;
  startedAt: number | null;
  lastAt: number | null;
  /** Equals SessionSummary.prompts. */
  prompts: number[];
}

/** GET /api/session_summaries?ids=<a,b> */
export interface SessionSummariesResponse {
  /** Every session. */
  activity: ActivityEntry[];
  /** Summaries of the requested ids that exist. */
  sessions: SessionSummary[];
}

/** SDK values, unchanged. */
export type McpState = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';

/** GET /api/harness_status */
export interface HarnessStatus {
  hostStartedAt: number;
  login: { ok: boolean; label: string };
  /** name: SDK window key (five_hour, seven_day, ...); used: 0..1 */
  limits: { name: string; used: number; resetsAt: number | null }[] | null;
  mcps: { name: string; state: McpState; error: string | null }[];
}
