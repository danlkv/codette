<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<!-- Dashboard: replaces the chat area. See doc/dashboard.spec.md. -->
<script>
  import { onMount, tick, untrack } from 'svelte';
  import { fetchSessionSummaries, fetchHarnessStatus } from '../utils/api.js';
  import Status from './dashboard/Status.svelte';
  import Timeline from './dashboard/Timeline.svelte';
  import ChatList from './dashboard/ChatList.svelte';
  import RelTime from './dashboard/RelTime.svelte';
  import {
    assignColors, activitySpans, weekEdges, addRange, rangeCovered, chatIndex, groupByCwd, runningTasks, slotColor, TASK_KIND,
  } from './dashboard/model.js';

  let {
    token, sessions = [], onClose, onOpen, onNew,
    // injectable for tests and previews
    api = { summaries: fetchSessionSummaries, status: fetchHarnessStatus },
  } = $props();

  let now = $state(Date.now());

  // ── Harness status ──
  let status = $state(null);
  let statusFailed = $state(false);
  function loadStatus() {
    api.status(token).then(s => { status = s; statusFailed = false; })
      .catch(e => { console.error('harness_status:', e); if (!status) statusFailed = true; });
  }

  // ── Summaries ──
  // Fetched per [since, until) range (until = Infinity: no upper bound) and by id.
  let activity = $state([]);
  let summaries = $state(new Map());
  let loaded = $state([]);          // merged ranges already fetched
  let pending = $state([]);         // ranges in flight
  let pendingIds = $state(new Set());
  let summariesFailed = $state(false);
  let activityLoaded = $state(false);

  function merge(r) {
    if (r.activity) { activity = r.activity; activityLoaded = true; }
    const m = new Map(summaries);
    for (const s of r.sessions ?? []) m.set(s.id, s);
    summaries = m;
  }

  /** Fetch a range unless it is loaded or in flight; `force` refetches it anyway. */
  async function loadRange(range, force = false) {
    if (!force && (rangeCovered(loaded, range) || rangeCovered(pending, range))) return;
    pending = [...pending, range];
    try {
      merge(await api.summaries({ since: range[0], until: range[1] }, token));
      loaded = addRange(loaded, range);
      summariesFailed = false;
    } catch (e) { console.error('session_summaries:', e); summariesFailed = true; }
    finally { pending = pending.filter(r => r !== range); }
  }

  async function loadIds(ids) {
    pendingIds = new Set([...pendingIds, ...ids]);
    try { merge(await api.summaries({ ids }, token)); }
    catch (e) { console.error('session_summaries:', e); }
    finally { const p = new Set(pendingIds); ids.forEach(i => p.delete(i)); pendingIds = p; }
  }

  // ── View state ──
  let weekStart = $state(null);   // null = last 7 days; else Sunday 00:00 of a picked week
  let focusId = $state(null);
  const edges = $derived(weekEdges(weekStart, now));
  // The live window has no upper bound, so sessions active now are included.
  const shown = $derived([edges[0], weekStart == null ? Infinity : edges[edges.length - 1]]);
  const liveSince = $derived(weekEdges(null, now)[0]);

  $effect(() => { const r = shown; untrack(() => loadRange(r)); });
  $effect(() => {
    const id = focusId;
    untrack(() => { if (id && !summaries.has(id) && !pendingIds.has(id)) loadIds([id]); });
  });

  // Refresh while open and visible: harness status, the live window (Running,
  // current chart), and the shown week when it reaches into the live window.
  const REFRESH_MS = 60e3;
  let lastRefresh = Date.now();
  function refresh() {
    lastRefresh = now = Date.now();
    loadStatus();
    loadRange([liveSince, Infinity], true);
    if (weekStart != null && shown[1] > liveSince) loadRange(shown, true);
  }
  onMount(() => {
    loadStatus();
    const t = setInterval(() => {
      if (document.hidden) { now = Date.now(); return; }
      refresh();
    }, REFRESH_MS);
    const onVis = () => { if (!document.hidden && Date.now() - lastRefresh >= REFRESH_MS) refresh(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  });

  const colors = $derived(assignColors(activitySpans(activity)));
  const chats = $derived(chatIndex(activity, summaries, sessions));
  const titles = $derived(new Map(chats.map(c => [c.id, c.title])));
  const groups = $derived(groupByCwd(chats));
  const running = $derived(runningTasks(summaries.values()));
  const weekLoading = $derived(!summariesFailed && !rangeCovered(loaded, shown));
  const rowPending = c => !summaries.has(c.id) && (pendingIds.has(c.id) || pending.some(([a]) => c.lastAt >= a));

  let listEl;
  async function focus(id, scroll = true) {
    focusId = focusId === id ? null : id;
    if (!focusId || !scroll) return;
    await tick();
    listEl?.querySelector(`[data-chat="${CSS.escape(focusId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
</script>

<section class="dash" aria-label="Dashboard">
  <div class="dash-head"><span>Dashboard</span><button class="close" onclick={onClose} title="Close dashboard">×</button></div>
  <div class="list" bind:this={listEl}>
    <Status {status} failed={statusFailed} {now} />

    {#if running.length}
      <section class="sec">
        <div class="sec-head">Running</div>
        {#each running as t}
          <button class="act" onclick={() => focus(t.chatId)}>
            <span class="sw" style:background={slotColor(colors.get(t.chatId))}></span>
            <span class="kind">{TASK_KIND[t.kind] ?? t.kind}</span>
            <span class="label" title={t.label}>{t.label}</span>
            <span class="chat" title={titles.get(t.chatId)}>{titles.get(t.chatId)}</span>
            {#if t.startedAt != null}<RelTime ts={t.startedAt} {now} />{/if}
          </button>
        {/each}
      </section>
    {/if}

    <section class="sec">
      <div class="sec-head">Activity</div>
      <Timeline {activity} {summaries} {colors} {titles} {edges} {weekStart} {weekLoading} yearLoading={!activityLoaded && !summariesFailed} {focusId} {now}
        onFocus={id => focus(id)} onWeek={w => weekStart = w} />
    </section>

    <section class="sec">
      <div class="sec-head">Chats</div>
      {#if summariesFailed && !chats.length}
        <span class="muted">unavailable</span>
      {:else}
        <ChatList {groups} {summaries} {colors} pending={rowPending} {focusId} {now}
          onFocus={id => focus(id, false)} {onOpen} {onNew} />
      {/if}
    </section>
  </div>
</section>

<style>
  .dash { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--bg-primary); }
  .dash-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 16px;
               border-bottom: 1px solid var(--border); font-size: .78rem; color: var(--text-muted); flex-shrink: 0; }
  .close { font: inherit; background: none; border: none; cursor: pointer;
           color: var(--text-dim); font-size: 1.1rem; line-height: 1; }
  .close:hover { color: var(--text); }
  .list { flex: 1; min-height: 0; overflow: auto; padding: 0 0 32px; }

  .dash :global {
    button { font: inherit; color: inherit; background: none; border: none; cursor: pointer; text-align: inherit; }
    button:disabled { cursor: default; }
    .muted { color: var(--text-muted); font-size: .78rem; }

    section.sec { border-bottom: 1px solid var(--border); padding: 0 16px 10px; }
    .sec-head { padding: 10px 0 6px; font-size: .7rem; font-weight: 600; letter-spacing: .06em;
                text-transform: uppercase; color: var(--text-muted); }

    .when { font-size: .7rem; color: var(--text-dim); white-space: nowrap; }
    .sw { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 2px; }
    .dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
    .dot.idle { background: var(--status-ok); }
    .dot.running { background: var(--accent-light); animation: dash-pulse 1.4s ease-in-out infinite; }
    .dot.warn, .dot.pending { background: #e5c07b; }
    .dot.err { background: var(--error); }
    .dot.off { background: var(--text-dim); }
    .linkish { color: var(--link); font-size: .72rem; padding: 0; }
    .linkish:hover { text-decoration: underline; }
    .menu-btn { border: 1px solid var(--border); border-radius: 4px; color: var(--text-dim); font-size: .72rem;
                padding: 3px 8px; white-space: nowrap; flex: none; transition: color .12s, border-color .12s; }
    .menu-btn:hover { color: var(--text); border-color: var(--text-dim); }
    .mcp-tabs button, .metrics button { font-size: .72rem; color: var(--text-dim); padding: 2px 6px;
                                        border-bottom: 1px solid transparent; }
    .mcp-tabs button:hover, .metrics button:hover:not(:disabled) { color: var(--text-muted); }
    .mcp-tabs button.on, .metrics button.on { color: var(--text); border-bottom-color: var(--accent); }
    .mcp-tabs button:disabled, .metrics button:disabled { opacity: .5; }

    /* status */
    .status { display: flex; flex-wrap: wrap; gap: 6px 20px; align-items: center; font-size: .78rem; }
    .status .k { color: var(--text-dim); margin-right: 6px; font-size: .7rem; }
    .status .item { white-space: nowrap; display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
    .status .item .name { overflow: hidden; text-overflow: ellipsis; }
    .limit { display: inline-flex; align-items: center; gap: 4px; margin-right: 10px; }
    .limit:last-child { margin-right: 0; }
    .meter { display: inline-block; width: 40px; height: 6px; border-radius: 3px; background: var(--bg-elevated); overflow: hidden; }
    .meter > span { display: block; height: 100%; background: var(--text-muted); }
    .meter.high > span { background: var(--accent-light); }
    .mcp-row { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; }
    .mcp-row input { font: inherit; font-size: .75rem; color: var(--text); background: var(--bg-elevated);
                     border: 1px solid var(--border); border-radius: 4px; padding: 4px 7px; width: 220px; outline: none; }
    .mcp-row input:focus { border-color: var(--accent-light); }
    .mcp-grid { flex-basis: 100%; display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
                gap: 4px 16px; max-height: 180px; overflow: auto; font-size: .75rem; }

    /* running */
    .act { display: flex; width: 100%; gap: 10px; align-items: center; padding: 3px 0; min-width: 0; font-size: .78rem; }
    .act:hover .label { color: var(--text); }
    .act .kind { flex: none; width: 5ch; color: var(--text-dim); font-size: .7rem; }
    .act .label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-muted); }
    .act .chat { flex: 0 1 30%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-dim); font-size: .7rem; }

    /* timeline */
    .tl .tl-head { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; justify-content: space-between; margin-bottom: 6px; }
    .tl .scroll { overflow-x: auto; overflow-y: hidden; padding: 2px 0; }
    .tl .year-wrap { margin-bottom: 12px; }
    .tl .year-wrap .scroll { padding: 2px; }
    .tl .ymax { font-size: .65rem; color: var(--text-dim); }
    .tl .ymax.wk { display: flex; justify-content: space-between; align-items: baseline; }
    .tl .year { display: grid; grid-template-rows: 14px repeat(7, 11px); gap: 2px; width: max-content; }
    .tl .year .month { grid-row: 1; font-size: .65rem; color: var(--text-dim); white-space: nowrap; }
    .tl .cell { display: block; width: 11px; height: 11px; padding: 0; border-radius: 2px; position: relative; z-index: 1; }
    .tl .cell:hover { outline: 1px solid var(--text-muted); }
    .tl .week-sel { border: 1px solid var(--text-muted); border-radius: 3px; margin: -2px; pointer-events: none; z-index: 2; }
    .tl .plot { display: grid; grid-template-columns: repeat(42, minmax(0, 1fr)); column-gap: 2px; height: 100px;
                align-items: end; border-bottom: 1px solid var(--border); min-width: 300px; }
    .tl .hour { height: 100%; display: flex; flex-direction: column-reverse; gap: 2px; min-width: 0; }
    .tl .hour.night { background: var(--night); }
    .tl .hour.day-start { box-shadow: -1px 0 0 var(--border); }
    .tl .seg { display: block; width: 100%; padding: 0; border-radius: 2px; min-height: 2px; }
    .tl .seg:hover { outline: 1px solid var(--text); }
    .tl .days { display: grid; grid-template-columns: repeat(42, minmax(0, 1fr)); column-gap: 2px; white-space: nowrap; min-width: 300px; overflow: clip;
                font-size: .65rem; color: var(--text-dim); padding-top: 3px; }
    .tl .days span { grid-row: 1; padding-left: 3px; min-width: 0; overflow: hidden; }
    .tl .days span.end { text-align: right; padding: 0; }
    .tl .legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; font-size: .7rem; color: var(--text-muted); }
    .tl .legend .sw { margin-right: 6px; }
    .tl .legend .chat { max-width: 22ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tl .legend .chat:hover { color: var(--text); }
    .tl.focused .seg:not(.on) { opacity: .2; }
    .tl.focused .legend .chat:not(.on) { opacity: .4; }
    .tl.focused .cell:not(.on) { opacity: .25; }
    .tl.focused .cell.on { background: var(--focus) !important; }
    .tl .tip { position: fixed; white-space: nowrap; max-width: calc(100vw - 8px); overflow: hidden; text-overflow: ellipsis;
               pointer-events: none; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 6px;
               padding: 4px 8px; font-size: .72rem; z-index: 60; color: var(--text); }

    /* chat list */
    .loc { margin-top: 4px; }
    .loc > .head { display: flex; gap: 12px; align-items: center; padding: 6px 0; }
    .loc .path { color: var(--code-color); font-size: .75rem; flex: 1; min-width: 0; display: flex; }
    .lpath { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
    .row { display: flex; gap: 8px; align-items: center; padding: 5px 8px 5px 12px; border-left: 2px solid transparent; cursor: pointer; }
    .row:hover { background: var(--bg-elevated); }
    .row.hl { background: var(--bg-elevated); border-left-color: var(--accent); }
    .row .title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .78rem; }
    .facts { font-size: .65rem; color: var(--text-dim); white-space: nowrap; }
    .detail { padding: 2px 8px 8px 28px; font-size: .72rem; color: var(--text-muted); }
    .detail h4 { margin: 6px 0 2px; font-size: .65rem; font-weight: 600; letter-spacing: .06em; color: var(--text-dim); text-transform: uppercase; }
    .detail ul { list-style: none; }
    .detail li { display: flex; gap: 0 8px; align-items: baseline; min-width: 0; }
    .detail li > * { flex: none; }
    .detail li > .dpath { flex: 0 1 auto; min-width: 0; display: flex; }
    .detail code { color: var(--code-color); font-family: inherit; }
    .dir-when { display: inline-block; min-width: 5.5em; }
    .ev { color: var(--text-dim); font-size: .65rem; }
    .st { display: inline-block; min-width: 7em; font-size: .65rem; color: var(--text-muted); }
    .st-succeeded { color: var(--status-ok); }
    .st-rejected { color: var(--error); }
  }

  @keyframes -global-dash-pulse { 0% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(1.35); } 100% { opacity: 1; transform: scale(1); } }

  @media (max-width: 640px) {
    .dash :global {
      section.sec { padding: 0 10px 10px; }
      .loc > .head { flex-wrap: wrap; }
      .loc .path { flex-basis: 100%; }
      .row { flex-wrap: wrap; }
      .row .title { flex-basis: calc(100% - 30px); white-space: normal; display: -webkit-box;
                    -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; }
      .detail { padding-left: 12px; }
      .detail li { flex-wrap: wrap; }
      .mcp-row input { width: 100%; }
      .status .item { white-space: normal; }
      .act .chat { display: none; }
      .menu-btn, .mcp-tabs button, .metrics button { min-height: 28px; }
    }
  }
</style>
