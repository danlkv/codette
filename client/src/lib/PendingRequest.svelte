<!-- SPDX-License-Identifier: Apache-2.0 -->
<script>
  import { choices } from '../../../shared/acp/form.js';

  // An ACP form the agent asks the user to fill in. Claude's questions use
  // QuestionBlock instead; this renders any other schema.
  let { msg, onRespond = null } = $props();

  const request = $derived(msg.request);
  const fields = $derived(Object.entries(request.requestedSchema?.properties ?? {}));
  const required = $derived(new Set(request.requestedSchema?.required ?? []));
  let values = $state({});

  function submit(event) {
    event.preventDefault();
    const content = {};
    for (const [key, field] of fields) {
      let value = values[key];
      if (value === undefined || value === '') continue;
      if (field.type === 'number' || field.type === 'integer') value = Number(value);
      if (field.type === 'array' && !value.length) continue;
      content[key] = value;
    }
    onRespond(msg.toolUseId, true, { content });
  }

  function toggle(key, value, on) {
    const current = values[key] ?? [];
    values[key] = on ? [...current, value] : current.filter((v) => v !== value);
  }
</script>

<form class="fblock" onsubmit={submit}>
  <div class="fheader">
    <span class="label">{request.message}</span>
    <span class="tag">awaiting</span>
  </div>
  {#each fields as [key, field] (key)}
    {@const options = choices(field)}
    <fieldset>
      <legend>{field.title ?? key}{#if required.has(key)} *{/if}</legend>
      {#if field.description}<p class="hint">{field.description}</p>{/if}
      {#if options && field.type === 'array'}
        {#each options as option}
          <label><input type="checkbox" checked={values[key]?.includes(option.const)}
            onchange={(e) => toggle(key, option.const, e.currentTarget.checked)} /> {option.title ?? option.const}</label>
        {/each}
      {:else if options}
        {#each options as option}
          <label><input type="radio" name={msg.toolUseId + key} value={option.const} bind:group={values[key]} />
            {option.title ?? option.const}</label>
        {/each}
      {:else if field.type === 'boolean'}
        <label><input type="checkbox" bind:checked={values[key]} /> Yes</label>
      {:else if field.type === 'number' || field.type === 'integer'}
        <input type="number" bind:value={values[key]} aria-label={field.title ?? key} />
      {:else}
        <input type="text" bind:value={values[key]} aria-label={field.title ?? key} />
      {/if}
    </fieldset>
  {/each}
  {#if onRespond}
    <div class="actions">
      <button type="submit" class="btn submit">Submit</button>
      <button type="button" class="btn" onclick={() => onRespond(msg.toolUseId, false)}>Decline</button>
    </div>
  {/if}
</form>

<style>
  .fblock { border: 1px solid var(--q-border, #92400e); border-radius: 8px; overflow: hidden;
    background: var(--bg-secondary); }
  .fheader { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
  .label { flex: 1; font-size: .85rem; color: var(--text); }
  .tag { font-size: .7rem; padding: 1px 6px; border-radius: 99px; background: #78350f; color: #fcd34d; }
  fieldset { border: 0; margin: 0; padding: 8px 12px 0; }
  legend { font-size: .75rem; color: var(--text-muted); padding: 0; margin-bottom: 4px; }
  .hint { margin: 0 0 4px; font-size: .75rem; color: var(--text-dim); }
  label { display: block; font-size: .85rem; padding: 2px 0; cursor: pointer; }
  input[type=text], input[type=number] { width: 100%; box-sizing: border-box; padding: 5px 8px; font: inherit;
    font-size: .85rem; background: var(--bg-primary); color: var(--text); border: 1px solid var(--border); border-radius: 5px; }
  .actions { display: flex; gap: 8px; padding: 8px 12px; }
  .btn { flex: 1; padding: 5px 0; border: 1px solid var(--border); border-radius: 5px; font-size: .8rem;
    font-weight: 500; cursor: pointer; background: var(--bg-primary); color: var(--text); }
  .btn.submit { color: #22c55e; }
  :global(:root[data-theme="light"]) .fblock { --q-border: #d97706; }
  :global(:root[data-theme="light"]) .tag { background: #fef3c7; color: #92400e; }
</style>
