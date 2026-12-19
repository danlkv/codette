<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<!-- Activity: year heatmap (from `activity`) above a 7-day chart (from summaries' prompts). -->
<script>
  import { tick } from 'svelte';
  import {
    yearGrid, yearSelectedCol, weekBins, isNight, isMidnight, binLabel, rangeLabel, fullDate, weekday,
    slotColor,
  } from './model.js';

  let {
    activity = [], summaries = new Map(), colors = new Map(), titles = new Map(),
    edges, weekStart = null, weekLoading = false, yearLoading = false, focusId = null, now,
    onFocus, onWeek,
  } = $props();

  // Only prompts has data; the others are reserved and render disabled.
  const METRICS = [
    { key: 'prompts', label: 'user prompts', enabled: true },
    { key: 'agent', label: 'agent messages' },
    { key: 'commits', label: 'git commits' },
    { key: 'lines', label: 'lines written' },
  ];
  const metric = METRICS[0];
  const YEAR_SHADES = [0, 1, 2, 3, 4].map(i => `var(--y${i})`);

  const year = $derived(yearGrid(activity, now));
  const selCol = $derived(yearSelectedCol(year, weekStart));
  const week = $derived(weekBins(
    [...summaries.values()].map(s => ({ id: s.id, lastAt: s.lastAt ?? 0, times: s.prompts ?? [] })),
    edges, colors));
  // Day labels start at local midnight; near the right edge they align to the end instead.
  const dayLabels = $derived(edges.slice(0, -1).flatMap((t, i) => {
    if (!isMidnight(t)) return [];
    const left = edges.length - 1 - i;
    return [left >= 3 ? { t, col: `${i + 1} / span ${Math.min(6, left)}`, end: false }
                      : { t, col: `-4 / -1`, end: true }];
  }));
  const legend = $derived(week.chats.filter(id => colors.has(id)));
  const others = $derived(week.chats.length - legend.length);
  const title = id => titles.get(id) ?? id.slice(0, 8);
  const colorOf = id => slotColor(colors.get(id));

  function cellTip(d) {
    const top = d.chats.slice(0, 3).map(([id, n]) => `${title(id)} (${n})`).join(', ');
    return `${fullDate(d.t)} · ${d.total} ${metric.label}` + (top ? ' · ' + top : '') +
      (d.chats.length > 3 ? `, +${d.chats.length - 3}` : '');
  }

  // Tooltip for chart marks (cells and segments carry data-tip).
  let tip = $state(null);
  function onMove(e) {
    const b = e.target.closest?.('[data-tip]');
    if (!b) { tip = null; return; }
    tip = { text: b.dataset.tip, x: e.clientX, y: e.clientY };
  }
  let tipEl = $state();
  const tipLeft = $derived.by(() => {
    if (!tip) return 0;
    const w = tipEl?.offsetWidth ?? 0;
    return Math.max(4, tip.x + 12 + w > window.innerWidth ? tip.x - 12 - w : tip.x + 12);
  });

  // Newest data in view on narrow screens; the chosen week in view after a pick.
  let root;
  $effect(() => {
    void weekStart; void year.weeks;
    tick().then(() => {
      if (!root) return;
      root.querySelectorAll('.scroll').forEach(x => x.scrollLeft = x.scrollWidth);
      if (weekStart != null) {
        const sel = root.querySelector('.week-sel'), sc = sel?.closest('.scroll');
        if (sel && sc) sc.scrollLeft = sel.offsetLeft - sc.clientWidth / 2;
      }
    });
  });

  function pick(fn) { tip = null; fn(); }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="tl" class:focused={!!focusId} bind:this={root} aria-label="Timeline of chats"
  style:--focus={focusId ? colorOf(focusId) : 'var(--text)'}
  onmousemove={onMove} onmouseleave={() => tip = null}>
  <div class="tl-head">
    <span class="metrics">
      {#each METRICS as m}
        <button class:on={m === metric} disabled={!m.enabled} title={m.enabled ? null : 'planned'}>{m.label}</button>
      {/each}
    </span>
  </div>

  <div class="year-wrap">
    <div class="ymax" title="max per day">{yearLoading ? '…' : year.max}</div>
    <div class="scroll">
      <div class="year" style:grid-template-columns="repeat({year.weeks}, 11px)">
        {#each year.months as m}
          <span class="month" style:grid-column={m.col + 1}>{m.label}</span>
        {/each}
        {#each year.days as d (d.t)}
          <span style:grid-column={d.col + 1} style:grid-row={d.row + 2}>
            <button class="cell" class:on={!!focusId && d.chats.some(([id]) => id === focusId)}
              style:background={YEAR_SHADES[d.level]} data-tip={cellTip(d)} aria-label={cellTip(d)}
              onclick={() => pick(() => onWeek(d.week))}></button>
          </span>
        {/each}
        {#if selCol != null}
          <span class="week-sel" style:grid-column={selCol + 1} style:grid-row="2 / 9"></span>
        {/if}
      </div>
    </div>
    <div class="legend"><span>{#each YEAR_SHADES as c}<span class="sw" style:background={c}></span>{/each}</span></div>
  </div>

  <div class="ymax wk">
    {#if weekStart != null}
      <button class="linkish" onclick={() => pick(() => onWeek(null))} title="Back to the last 7 days">{rangeLabel(edges[0], edges[edges.length - 1])} ×</button>
    {:else}<span></span>{/if}
    <span title="max per 4 hours">{weekLoading ? '…' : week.max}</span>
  </div>
  <div class="scroll">
    <div class="plot">
      {#each week.bins as b, i}
        <div class="hour" class:night={isNight(edges[i])} class:day-start={i > 0 && isMidnight(edges[i])}>
          {#each b as { id, k } (id)}
            <button class="seg" class:on={id === focusId}
              style:height="calc({k / week.max * 100}% - 2px)" style:background={colorOf(id)}
              data-tip="{title(id)} · {k} {metric.label} · {binLabel(edges, i)}"
              aria-label="{title(id)} · {k} {metric.label} · {binLabel(edges, i)}"
              onclick={() => pick(() => onFocus(id))}></button>
          {/each}
        </div>
      {/each}
    </div>
    <div class="days">
      {#each dayLabels as d (d.t)}
        <span class:end={d.end} style:grid-column={d.col} title={fullDate(d.t)}>{weekday(d.t)}</span>
      {/each}
    </div>
  </div>
  <div class="legend">
    {#each legend as id (id)}
      <button class="chat" class:on={id === focusId} title={title(id)} onclick={() => onFocus(id)}><span class="sw" style:background={colorOf(id)}></span>{title(id)}</button>
    {/each}
    {#if others}<span><span class="sw" style:background={slotColor(null)}></span>{others} other</span>{/if}
  </div>

  {#if tip}
    <div class="tip" bind:this={tipEl} style:left="{tipLeft}px" style:top="{tip.y + 12}px">{tip.text}</div>
  {/if}
</div>
