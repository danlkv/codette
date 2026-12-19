<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<!-- Chats grouped by working directory. The focused chat expands. -->
<script>
  import RelTime from './RelTime.svelte';
  import { slotColor, factsText, dirGroups, plural, pushTarget, pushStatus } from './model.js';

  let {
    groups = [], summaries = new Map(), colors = new Map(), pending = () => false,
    focusId = null, now, onFocus, onOpen, onNew,
  } = $props();

  function rowClick(e, id) {
    if (e.target.closest('button')) return;
    onFocus(id);
  }
</script>

{#each groups as g (g.cwd)}
  <div class="loc">
    <div class="head">
      <span class="path"><span class="lpath" title={g.cwd ?? ''}><bdi>{g.cwd ?? '?'}</bdi></span></span>
      {#if g.cwd}<button class="menu-btn" onclick={() => onNew(g.cwd)}>+ new session here</button>{/if}
    </div>
    {#each g.chats as c (c.id)}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="row" class:hl={c.id === focusId} data-chat={c.id} onclick={e => rowClick(e, c.id)}>
        <span class="sw" style:background={colors.has(c.id) ? slotColor(colors.get(c.id)) : null}></span>
        {#if c.agentState}<span class="dot {c.agentState}" title={c.agentState}></span>{/if}
        <span class="title" title={c.title}>{c.title}</span>
        {#if summaries.get(c.id)}
          <span class="facts">{factsText(summaries.get(c.id))} {c.id === focusId ? '▴' : '▾'}</span>
        {:else if pending(c)}
          <span class="facts">…</span>
        {/if}
        <RelTime ts={c.lastAt} {now} />
        <button class="menu-btn" onclick={() => onOpen(c.id)}>open</button>
      </div>
      {#if c.id === focusId && summaries.get(c.id)}
        {@const s = summaries.get(c.id)}
        {@const dirs = dirGroups(s)}
        {#if dirs.length || s.pushes?.length}
          <div class="detail">
            {#if dirs.length}
              <h4>Directories worked</h4>
              <ul>
                {#each dirs as d (d.dir)}
                  <li title={d.list}>
                    <span class="dir-when">{#if d.lastAt != null}<RelTime ts={d.lastAt} {now} />{/if}</span>
                    <code class="dpath"><span class="lpath"><bdi>{d.dir ?? '(unresolved)'}</bdi></span></code>
                    <span class="ev">{plural(d.count, 'file')} · {d.ops}</span>
                  </li>
                {/each}
              </ul>
            {/if}
            {#if s.pushes?.length}
              <h4>Pushed to</h4>
              <ul>
                {#each s.pushes as p}
                  <li>
                    <span class="st st-{p.status}">{pushStatus(p)}</span>
                    <code>{pushTarget(p)}</code>
                    {#if p.force}<span class="ev">force</span>{/if}
                    {#if p.delete}<span class="ev">delete</span>{/if}
                    {#if p.commit}<span class="ev">{p.commit.slice(0, 7)}</span>{/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {/if}
      {/if}
    {/each}
  </div>
{/each}
