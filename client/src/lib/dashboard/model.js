// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// Pure dashboard logic: no DOM, no fetches. Times are epoch ms; calendar
// math (days, 4-hour bins) uses the local time zone.

export const HOUR = 3600e3;
export const DAY = 24 * HOUR;
export const BIN_HOURS = 4;
export const NBINS = 42;            // 7 days × 6 four-hour bins
export const SLOTS = 8;             // chart colors --s1..--s8
export const NIGHT_END_HOUR = 8;    // bins starting before 8am are shaded

// ── Colors ───────────────────────────────────────────────────────────────────

/** CSS color for a slot number (1..SLOTS); no slot → the "other" gray. */
export function slotColor(slot) {
  return slot ? `var(--s${slot})` : 'var(--s-other)';
}

/**
 * Give each chat a fixed color slot.
 * chats: [{ id, start, end }]. Oldest `start` first (ties: id ascending), a chat
 * takes a slot whose holder ended at least `gap` before this chat starts:
 * unused slots first, else the slot whose holder ended earliest; ties → lowest
 * slot. No such slot → no entry (gray). A chat that starts after all others
 * never changes earlier chats' slots.
 * Returns Map id → slot (1..slots).
 */
export function assignColors(chats, { slots = SLOTS, gap = 7 * DAY } = {}) {
  const holderEnd = Array(slots).fill(-Infinity);
  const out = new Map();
  const sorted = [...chats].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const c of sorted) {
    let best = -1;
    for (let i = 0; i < slots; i++)
      if (c.start - holderEnd[i] >= gap && (best < 0 || holderEnd[i] < holderEnd[best])) best = i;
    if (best >= 0) { out.set(c.id, best + 1); holderEnd[best] = c.end; }
  }
  return out;
}

/** Color spans from `activity` entries: first prompt hour → lastAt. */
export function activitySpans(activity) {
  return activity.map(a => {
    const first = a.hours?.length ? a.hours[0][0] : a.lastAt;
    return { id: a.id, start: Math.min(first, a.lastAt), end: a.lastAt };
  });
}

// ── Time formatting ──────────────────────────────────────────────────────────

export function relTime(ts, now) {
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}

export function relUntil(ts, now) {
  const s = Math.max(0, (ts - now) / 1000);
  if (s < 3600) return 'in ' + Math.max(1, Math.round(s / 60)) + 'm';
  if (s < 86400) return 'in ' + Math.round(s / 3600) + 'h';
  return 'in ' + Math.round(s / 86400) + 'd';
}

export function exactTime(ts) {
  return new Date(ts).toLocaleString();
}

export function uptime(ms) {
  const m = Math.max(0, Math.floor(ms / 60e3)), d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}

export function plural(k, one, many = one + 's') {
  return `${k} ${k === 1 ? one : many}`;
}

// ── Calendar helpers ─────────────────────────────────────────────────────────

export function dayStart(t) {
  const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime();
}

/** Sunday 00:00 of the week containing t. */
export function weekStartOf(t) {
  const d = new Date(dayStart(t)); d.setDate(d.getDate() - d.getDay()); return d.getTime();
}

function addHours(t, h) {
  const d = new Date(t); d.setHours(d.getHours() + h); return d.getTime();
}

// ── Year row ────────────────────────────────────────────────────────────────

/** Shade level 0..4 for a day count, relative to the busiest day. */
export function yearLevel(k, max) {
  return k <= 0 ? 0 : Math.min(4, 1 + Math.floor((k - 1) / Math.max(1, max) * 4));
}

/**
 * Year heatmap: one cell per day from the Sunday ~1 year back to today.
 * Columns are weeks (Sun..Sat). Counts come from `activity` hours.
 * Returns { start, weeks, max, months: [{col, label}],
 *           days: [{ t, col, row, total, level, chats: [[id, count]] (desc), week }] }.
 */
export function yearGrid(activity, now) {
  const today = dayStart(now);
  const s = new Date(today); s.setDate(s.getDate() - 364 - s.getDay());
  const start = s.getTime();
  const perDay = new Map();
  for (const a of activity) for (const [h, c] of a.hours ?? []) {
    if (h < start || !c) continue;
    const k = dayStart(h);
    const m = perDay.get(k) ?? perDay.set(k, new Map()).get(k);
    m.set(a.id, (m.get(a.id) ?? 0) + c);
  }
  const days = [];
  for (const d = new Date(start); d.getTime() <= today; d.setDate(d.getDate() + 1)) {
    const t = d.getTime(), m = perDay.get(t);
    const chats = m ? [...m].sort((x, y) => y[1] - x[1]) : [];
    days.push({ t, col: Math.floor(days.length / 7), row: d.getDay(), week: weekStartOf(t),
                total: chats.reduce((x, [, c]) => x + c, 0), chats });
  }
  const max = Math.max(1, ...days.map(d => d.total));
  for (const d of days) d.level = yearLevel(d.total, max);
  const months = days.filter(d => new Date(d.t).getDate() === 1)
    .map(d => ({ col: d.col, label: new Date(d.t).toLocaleDateString(undefined, { month: 'short' }) }));
  return { start, weeks: days.length ? days[days.length - 1].col + 1 : 0, max, months, days };
}

/** Column of the year grid holding the week that starts at weekStart (null → last). */
export function yearSelectedCol(grid, weekStart) {
  if (weekStart == null) return grid.weeks - 1;
  const d = grid.days.find(x => x.week === weekStart);
  return d ? d.col : null;
}

// ── 7-day chart ──────────────────────────────────────────────────────────────

/**
 * NBINS+1 bin edges. weekStart null → the bins ending with the current
 * 4-hour bin; otherwise bins start at weekStart. Wall-clock 4-hour steps.
 */
export function weekEdges(weekStart, now) {
  let first;
  if (weekStart == null) {
    const cur = new Date(now);
    cur.setHours(Math.floor(cur.getHours() / BIN_HOURS) * BIN_HOURS, 0, 0, 0);
    first = addHours(cur.getTime(), -BIN_HOURS * (NBINS - 1));
  } else first = weekStart;
  return Array.from({ length: NBINS + 1 }, (_, i) => addHours(first, BIN_HOURS * i));
}

/** Index of the bin holding t, or -1. */
export function binIndex(t, edges) {
  if (t < edges[0] || t >= edges[edges.length - 1]) return -1;
  let lo = 0, hi = edges.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (edges[mid] <= t) lo = mid; else hi = mid; }
  return lo;
}

/**
 * Stack per-chat event counts into bins.
 * chats: [{ id, lastAt, times: number[] }]; colors: Map id → slot.
 * Stack order (bottom first): colored chats, then gray; newer first.
 * Returns { bins: [[{ id, k }]], max, chats: ids with events in range, in stack order }.
 */
export function weekBins(chats, edges, colors) {
  const order = [...chats].sort((a, b) =>
    (colors.has(a.id) ? 0 : 1) - (colors.has(b.id) ? 0 : 1) || b.lastAt - a.lastAt);
  const bins = Array.from({ length: edges.length - 1 }, () => []);
  const present = [];
  for (const c of order) {
    const per = new Map();
    for (const t of c.times ?? []) { const i = binIndex(t, edges); if (i >= 0) per.set(i, (per.get(i) ?? 0) + 1); }
    if (!per.size) continue;
    present.push(c.id);
    for (const [i, k] of per) bins[i].push({ id: c.id, k });
  }
  const max = Math.max(1, ...bins.map(b => b.reduce((x, y) => x + y.k, 0)));
  return { bins, max, chats: present };
}

export function isNight(binStart) {
  return new Date(binStart).getHours() < NIGHT_END_HOUR;
}

export function isMidnight(t) {
  const d = new Date(t); return d.getHours() === 0 && d.getMinutes() === 0;
}

/** "Fri, Dec 19, 4:00 PM – 8:00 PM" */
export function binLabel(edges, i) {
  return new Date(edges[i]).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    + ' – ' + new Date(edges[i + 1]).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "Dec 7 – Dec 13" for the window [t0, t1). */
export function rangeLabel(t0, t1) {
  const f = t => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${f(t0)} – ${f(t1 - 1)}`;
}

export function fullDate(t) {
  return new Date(t).toLocaleDateString(undefined, { dateStyle: 'full' });
}

export function weekday(t) {
  return new Date(t).toLocaleDateString(undefined, { weekday: 'short' });
}

// ── Loaded ranges ───────────────────────────────────────────────────────────

/**
 * Ranges are [since, until) pairs; until = Infinity means no upper bound.
 * Returns a new list, sorted by since, with overlapping or touching ranges
 * merged. Empty ranges (until <= since) are dropped.
 */
export function addRange(ranges, range) {
  const all = [...ranges, range].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of all) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** True when the union of `ranges` contains [since, until). Empty ranges are always covered. */
export function rangeCovered(ranges, [since, until]) {
  if (until <= since) return true;
  return addRange(ranges, [0, 0]).some(([a, b]) => a <= since && until <= b);
}

// ── Chats ────────────────────────────────────────────────────────────────────

/**
 * One entry per chat from three sources: `activity` (every session),
 * loaded summaries (Map id → SessionSummary), and the app's session list.
 * Returns [{ id, title, cwd, lastAt, agentState }].
 */
export function chatIndex(activity = [], summaries = new Map(), appSessions = []) {
  const out = new Map();
  const put = (id, f) => out.set(id, { ...(out.get(id) ?? { id, title: '', cwd: null, lastAt: 0, agentState: null }), ...f(out.get(id)) });
  for (const a of activity)
    put(a.id, () => ({ title: a.title || '', cwd: a.cwd ?? null, lastAt: a.lastAt ?? 0 }));
  for (const s of summaries.values())
    put(s.id, o => ({ title: s.title || o?.title || '', cwd: o?.cwd ?? s.cwd ?? null, lastAt: Math.max(o?.lastAt ?? 0, s.lastAt ?? 0) }));
  for (const s of appSessions)
    put(s.id, o => ({
      title: s.name || o?.title || s.title || '',
      cwd: o?.cwd ?? s.cwd ?? null,
      lastAt: Math.max(o?.lastAt ?? 0, s.ts ?? 0),
      agentState: s.agentState ?? null,
    }));
  for (const c of out.values()) if (!c.title) c.title = c.id.slice(0, 8);
  return [...out.values()];
}

/** Group chats by cwd; groups and chats newest first. */
export function groupByCwd(chats) {
  const m = new Map();
  for (const c of chats) (m.get(c.cwd) ?? m.set(c.cwd, []).get(c.cwd)).push(c);
  return [...m].map(([cwd, list]) => {
    list.sort((a, b) => b.lastAt - a.lastAt);
    return { cwd, lastAt: list[0].lastAt, chats: list };
  }).sort((a, b) => b.lastAt - a.lastAt);
}

// ── Summary facts ────────────────────────────────────────────────────────────

export const OP_MARK = { create: 'A', update: 'M', write: 'W', delete: 'D' };
const target = f => f.path ?? f.expression;

/** File findings that change something (not read/unknown). */
export function modifiedFiles(s) {
  return (s.files ?? []).filter(f => f.operation in OP_MARK);
}

/** { files: distinct modified targets, pushes: pushes git confirmed } */
export function facts(s) {
  return {
    files: new Set(modifiedFiles(s).map(target)).size,
    pushes: (s.pushes ?? []).filter(p => p.status === 'succeeded').length,
  };
}

export function factsText(s) {
  const f = facts(s);
  return `${plural(f.files, 'file')} · ${plural(f.pushes, 'push', 'pushes')}`;
}

function parentDir(p) {
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '/';
}

/**
 * Directories worked: modified files grouped by parent directory, ordered by
 * the summary's `dirs` (latest first, unresolved last).
 * Returns [{ dir (null = unresolved), lastAt, count, ops, list }]
 * where ops = distinct op marks ("AM") and list = "M /a/b" lines.
 */
export function dirGroups(s) {
  const m = new Map();
  for (const f of modifiedFiles(s)) {
    const d = f.path ? parentDir(f.path) : null;
    const e = m.get(d) ?? m.set(d, { files: [], lastAt: null }).get(d);
    e.files.push(f);
    if (f.timestamp != null) e.lastAt = e.lastAt == null ? f.timestamp : Math.max(e.lastAt, f.timestamp);
  }
  const order = new Map((s.dirs ?? []).map((d, i) => [d.dir, { i, lastAt: d.lastAt }]));
  return [...m].map(([dir, e]) => ({
    dir,
    lastAt: order.get(dir)?.lastAt ?? e.lastAt,
    count: new Set(e.files.map(target)).size,
    ops: [...new Set(e.files.map(f => OP_MARK[f.operation]))].join(''),
    list: e.files.map(f => `${OP_MARK[f.operation]} ${target(f)}`).join('\n'),
  })).sort((a, b) => (a.dir === null) - (b.dir === null) || (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

/** "origin → main" with "?" for unknown parts. */
export function pushTarget(p) {
  return `${p.remote ?? '?'} → ${p.branch ?? (p.tag ? 'tag ' + p.tag : '?')}`;
}

export function pushStatus(p) {
  return p.status.replaceAll('_', ' ');
}

// ── Running tasks ────────────────────────────────────────────────────────────

export const TASK_KIND = { subagent: 'agent', bash: 'cmd', watch: 'watch' };

/** Running tasks of all summaries, newest first: [{ ...task, chatId }]. */
export function runningTasks(summaries) {
  const out = [];
  for (const s of summaries) for (const t of s.running ?? []) out.push({ ...t, chatId: s.id });
  return out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

// ── Harness status ───────────────────────────────────────────────────────────

export const MCP_STATES = ['failed', 'needs auth', 'pending', 'connected', 'disabled'];
export const MCP_DOT = { 'connected': 'idle', 'needs auth': 'warn', 'pending': 'pending', 'failed': 'err', 'disabled': 'off' };

export function mcpCounts(mcps) {
  const c = Object.fromEntries(MCP_STATES.map(s => [s, 0]));
  for (const m of mcps) c[m.state] = (c[m.state] ?? 0) + 1;
  return c;
}

/** MCPs in `state` ('all' = any) whose name contains `filter`; problems first, then by name. */
export function mcpVisible(mcps, state, filter) {
  const q = filter.toLowerCase();
  const rank = s => { const i = MCP_STATES.indexOf(s); return i < 0 ? MCP_STATES.length : i; };
  return mcps
    .filter(m => (state === 'all' || m.state === state) && m.name.toLowerCase().includes(q))
    .sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name));
}

/** Count label: "need auth" reads better than "needs auth" after a number. */
export function mcpStateLabel(state) {
  return state === 'needs auth' ? 'need auth' : state;
}
