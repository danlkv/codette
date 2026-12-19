// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov
//
// Harness status for the dashboard (doc/dashboard.contract.md, "Harness status").

import { query } from '@anthropic-ai/claude-agent-sdk';

const LIMIT_NAMES = { five_hour: '5h', seven_day: 'week' };

// Pure: SDK answers → GET /api/harness_status body.
export function toHarnessStatus({ hostStartedAt, account, mcps, usage }) {
  const label = account?.email || account?.apiProvider || 'not logged in';
  const windows = usage?.rate_limits_available ? usage.rate_limits : null;
  const limits = windows && Object.entries(windows)
    .filter(([, w]) => w && w.utilization != null && w.resets_at)
    .map(([key, w]) => ({
      name: Object.hasOwn(LIMIT_NAMES, key) ? LIMIT_NAMES[key] : key,
      used: w.utilization / 100,
      resetsAt: w.resets_at ? Date.parse(w.resets_at) : null,
    }));
  return {
    hostStartedAt,
    login: { ok: !!(account?.email || account?.apiProvider), label },
    limits: limits && limits.length ? limits : null,
    mcps: (mcps || []).map(m => ({
      name: m.name,
      state: m.status === 'needs-auth' ? 'needs auth' : m.status,
      error: m.error || null,
    })),
  };
}

// `fn()`'s answer, or a rejection when it does not answer within `ms`.
function within(ms, fn) {
  let timer;
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// MCP servers start as 'pending'; poll until they settle or `waitMs` ends.
// A re-poll that fails or times out keeps the last answer.
async function settledMcps(q, waitMs, stepMs) {
  const end = Date.now() + waitMs;
  let mcps = await within(waitMs, () => q.mcpServerStatus());
  while (mcps.some(m => m.status === 'pending') && Date.now() < end) {
    await new Promise(r => setTimeout(r, Math.min(stepMs, end - Date.now())));
    try { mcps = await within(Math.max(1, end - Date.now()), () => q.mcpServerStatus()); } catch { break; }
  }
  return mcps;
}

// Asks a short-lived idle SDK query. Each part fails independently; a part that
// does not answer within `waitMs` counts as failed. The query is always aborted.
export async function fetchHarnessStatus({ hostStartedAt, queryFn = query, waitMs = 10000, stepMs = 500 }) {
  const abortController = new AbortController();
  try {
    let q = null;  // stays null if the query cannot start: every part then fails
    try {
      q = queryFn({
        prompt: (async function* () { await new Promise(() => {}); })(),
        options: { abortController, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
      });
    } catch {}
    const ask = fn => within(waitMs, fn).catch(() => null);
    const [account, mcps, usage] = await Promise.all([
      ask(() => q.accountInfo()),
      Promise.resolve().then(() => settledMcps(q, waitMs, stepMs)).catch(() => null),
      ask(() => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })),
    ]);
    return toHarnessStatus({ hostStartedAt, account, mcps, usage });
  } finally {
    abortController.abort('stop');
  }
}
