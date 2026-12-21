<!-- SPDX-License-Identifier: Apache-2.0 -->
<script>
  import { writable } from 'svelte/store';
  import { modelRegistry } from '../store.js';

  let { backend, agents, agentId, draft, sessionId, cwd, values, chooseOption, chooseAgent } = $props();
  const empty = writable([]);
  let options = $derived(backend.configOptions ?? empty);
  let loading = $state(false);
  let controls = $derived($options.filter(o => o.type === 'select' &&
    (['model','thought_level','mode'].includes(o.category) || ['model','effort','mode'].includes(o.configId))));

  async function load() {
    loading = true;
    try { await backend.loadOptions(agentId, cwd, sessionId); }
    finally { loading = false; }
  }
</script>

{#if agentId && agentId !== 'demo' && (backend.loadOptions || $modelRegistry.length)}
  <div class="session-options">
    {#if draft && agents.length > 1}
      <select aria-label="Agent" value={agentId} onchange={e => chooseAgent(e.currentTarget.value)}>
        {#each agents as agent}
          <option value={agent.id}>{agent.name}</option>
        {/each}
      </select>
    {/if}
    {#if !backend.loadOptions}
      <select aria-label="Model" value={draft ? values.model ?? '' : ''}
        onchange={e => chooseOption('model', e.currentTarget.value)}>
        <option value="" disabled>Model</option>
        {#each $modelRegistry as model}
          <option value={model.value}>{model.displayName ?? model.value}</option>
        {/each}
      </select>
    {:else if agentId === 'opencode' && !controls.length}
      <span>Model settings available after the first message</span>
    {:else if !controls.length}
      <button onclick={load} disabled={loading}>{loading ? 'Loading…' : (draft && values.model) || 'Model ▾'}</button>
    {:else}
      {#each controls as control (control.configId)}
        {@const current = draft ? values[control.configId] ?? control.currentValue : control.currentValue}
        <select aria-label={control.name} title={control.description ?? control.name}
          value={current} onchange={e => chooseOption(control.configId, e.currentTarget.value)}>
          {#each control.options.flatMap(entry => entry.options ?? [entry]) as choice}
            <option value={choice.value} title={choice.description}>{choice.name}</option>
          {/each}
        </select>
      {/each}
    {/if}
  </div>
{/if}

<style>
  .session-options { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
  button, select {
    font: inherit; font-size: .78rem; line-height: 1.4; color: var(--text-muted);
    background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 7px;
    padding: 4px 8px; cursor: pointer; max-width: min(45vw, 16rem); text-overflow: ellipsis;
  }
  select:hover, button:hover, :focus-visible { color: var(--accent-light); border-color: var(--accent); }
  button:disabled { cursor: progress; }
</style>
