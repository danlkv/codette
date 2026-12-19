<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<!-- Account and Host sections from GET /api/harness_status. -->
<script>
  import { uptime, exactTime, mcpCounts, mcpVisible, mcpLook, limitLabel } from './model.js';

  let { status = null, failed = false, now } = $props();

  // MCP lists may hold 50+ servers, many failing: collapsed view shows counts only.
  let open = $state(false);
  let tab = $state('all');
  let filter = $state('');

  const counts = $derived(status ? mcpCounts(status.mcps) : {});
  const shown = $derived(status && open ? mcpVisible(status.mcps, tab, filter) : []);
  const tabs = $derived(['all', ...Object.keys(counts).filter(s => counts[s]).sort((a, b) => mcpLook(a).rank - mcpLook(b).rank)]);
  const problems = ['failed', 'needs-auth'];

  function show(st) { open = true; tab = st; }
</script>

<section class="sec">
  <div class="sec-head">Account</div>
  <div class="status">
    {#if !status}
      <span class="item muted">{failed ? 'unavailable' : '…'}</span>
    {:else}
      <span class="item"><span class="k">Login</span><span class="dot {status.login.ok ? 'idle' : 'err'}"></span> {status.login.label}</span>
      <span class="item"><span class="k">Limits</span>
        {#if status.limits}
          {#each status.limits as l}
            <span class="limit" title={l.resetsAt != null ? `resets ${exactTime(l.resetsAt)}` : null}>{limitLabel(l.name)}
              <span class="meter" class:high={l.used >= 0.8}><span style="width:{Math.round(l.used * 100)}%"></span></span>
              {Math.round(l.used * 100)}%</span>
          {/each}
        {:else}
          <span class="muted">unavailable</span>
        {/if}
      </span>
    {/if}
  </div>
</section>

<section class="sec">
  <div class="sec-head">Host</div>
  <div class="status">
    {#if !status}
      <span class="item muted">{failed ? 'unavailable' : '…'}</span>
    {:else}
      <span class="item" title={exactTime(status.hostStartedAt)}><span class="k">Uptime</span>{uptime(now - status.hostStartedAt)}</span>
      <span class="item"><span class="k">MCPs</span>{#if !open}{counts.connected ?? 0}/{status.mcps.length} active{/if}</span>
      {#if !open}
        {#each problems as st}
          {#if counts[st]}
            <button class="linkish" onclick={() => show(st)}><span class="dot {mcpLook(st).dot}"></span> {counts[st]} {mcpLook(st).label}</button>
          {/if}
        {/each}
      {/if}
      {#if status.mcps.length}
        <button class="linkish" onclick={() => open ? (open = false) : show('all')}>{open ? 'hide ▴' : 'all ▾'}</button>
      {/if}
      {#if open}
        <div class="mcp-row mcp-tabs">
          {#each tabs as st}
            <button class:on={tab === st} onclick={() => tab = st}>{st === 'all' ? 'all' : mcpLook(st).label} {st === 'all' ? status.mcps.length : counts[st]}</button>
          {/each}
          <input placeholder="filter by name…" bind:value={filter} aria-label="Filter MCP servers" />
        </div>
        <div class="mcp-grid">
          {#each shown as m}
            <span class="item" title={m.error ? `${mcpLook(m.state).label}: ${m.error}` : mcpLook(m.state).label}><span class="dot {mcpLook(m.state).dot}"></span> <span class="name">{m.name}</span></span>
          {/each}
        </div>
      {/if}
    {/if}
  </div>
</section>
