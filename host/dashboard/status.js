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
      name: LIMIT_NAMES[key] || key,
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

// MCP servers start as 'pending'; poll until they settle or the wait ends.
async function settledMcps(q, waitMs, stepMs) {
  const end = Date.now() + waitMs;
  for (;;) {
    const mcps = await q.mcpServerStatus();
    if (!mcps.some(m => m.status === 'pending') || Date.now() >= end) return mcps;
    await new Promise(r => setTimeout(r, stepMs));
  }
}

// Asks a short-lived idle SDK query. Each part fails independently.
export async function fetchHarnessStatus({ hostStartedAt, queryFn = query, waitMs = 10000, stepMs = 500 }) {
  const abortController = new AbortController();
  const q = queryFn({
    prompt: (async function* () { await new Promise(() => {}); })(),
    options: { abortController, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
  });
  const safe = p => Promise.resolve().then(p).catch(() => null);
  try {
    const [account, mcps, usage] = await Promise.all([
      safe(() => q.accountInfo()),
      safe(() => settledMcps(q, waitMs, stepMs)),
      safe(() => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })),
    ]);
    return toHarnessStatus({ hostStartedAt, account, mcps, usage });
  } finally {
    abortController.abort('stop');
  }
}
