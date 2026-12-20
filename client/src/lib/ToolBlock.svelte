<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<script>
  import { toolIcon } from '../utils/tools.js';
  import { sessionCwd } from '../store.js';
  let { tool, running = false, onOpenFile = null, badge = null } = $props(); // tool: { name, summary, input, id }

  const shell = $derived(tool.shell ?? (tool.name === 'Bash' ? { command: tool.input?.command } : null));
  const description = $derived([tool.input?.description, tool.input?.command_description]
    .find(value => typeof value === 'string' && value.trim())?.trim());
  const exit = $derived(shell?.exit?.signal || shell?.exit?.exitCode);
  let open = $state(false);

  function rel(path) {
    if (!path || !$sessionCwd) return path;
    const prefix = $sessionCwd.endsWith('/') ? $sessionCwd : $sessionCwd + '/';
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  }

  function editDiff(input) {
    if (!input?.old_string && !input?.new_string) return null;
    const oldLines = (input.old_string ?? '').split('\n');
    const newLines = (input.new_string ?? '').split('\n');
    return { oldLines, newLines };
  }
</script>

<div class="tool" class:open>
  <button class="header" onclick={() => open = !open} title="Click to {open ? 'collapse' : 'expand'}">
    {#if shell}
      <span class="icon">❯</span>
      <span class="arg command">{description || shell.command || tool.name}</span>
    {:else}
      <span class="icon">{toolIcon(tool.name)}</span>
      <span class="name">{tool.name}</span>
      {#if tool.summary}
        <span class="sep">›</span>
        <span class="arg">{rel(tool.summary)}</span>
      {/if}
    {/if}
    <span class="spacer"></span>
    {#if badge}
      {@render badge()}
    {:else if shell}
      {#if shell.cancelled}
        <span class="badge" role="img" aria-label="Cancelled" title="Cancelled">⊘</span>
      {:else if tool.failed}
        {@const failure = exit != null && exit !== 0 ? ' ' + exit : ''}
        <span class="badge failed" role="img" aria-label={'Failed' + failure} title={'Failed' + failure}>✗{failure}</span>
      {:else if running}
        <span class="badge running" role="img" aria-label="Running" title="Running">⟳</span>
      {:else}
        <span class="badge done" role="img" aria-label="Completed" title="Completed">✓</span>
      {/if}
    {:else if tool.failed}
      <span class="badge failed">failed</span>
    {:else if running}
      <span class="badge running">running</span>
    {:else}
      <span class="badge done">done</span>
    {/if}
    <span class="chevron">{open ? '▾' : '▸'}</span>
  </button>
  {#if badge && shell?.command && description && !open}
    <pre class="permission-command">{shell.command}</pre>
  {/if}
  {#if open}
    <div class="detail">
      {#if shell}
        <pre>{shell.command}</pre>
        {#if shell.exit?.exitCode != null}<div class="diff-path">Exit code {shell.exit.exitCode}</div>{/if}
        {#if shell.exit?.signal}<div class="diff-path">Signal {shell.exit.signal}</div>{/if}
        {#if shell.cwd}<div class="diff-path">{shell.cwd}</div>{/if}
        {#if tool.input}
          <details><summary>{tool.name} input</summary><pre>{JSON.stringify(tool.input, null, 2)}</pre></details>
        {/if}
      {:else if tool.input}
        {#if tool.name === 'Edit' && editDiff(tool.input)}
          {@const diff = editDiff(tool.input)}
          {#if tool.input.file_path}
            <div class="diff-path">
              {rel(tool.input.file_path)}
              {#if onOpenFile}<button class="open-file" onclick={() => onOpenFile(tool.input.file_path)}>open file</button>{/if}
            </div>
          {/if}
          <div class="diff">
            {#each diff.oldLines as line}
              <div class="diff-line del"><span class="diff-sig">-</span><span class="diff-text">{line}</span></div>
            {/each}
            {#each diff.newLines as line}
              <div class="diff-line add"><span class="diff-sig">+</span><span class="diff-text">{line}</span></div>
            {/each}
          </div>
        {:else if tool.name === 'Write' && tool.input?.content != null}
          {#if tool.input.file_path}
            <div class="diff-path">
              {rel(tool.input.file_path)}
              {#if onOpenFile}<button class="open-file" onclick={() => onOpenFile(tool.input.file_path)}>open file</button>{/if}
            </div>
          {/if}
          <div class="diff">
            {#each tool.input.content.split('\n') as line}
              <div class="diff-line add"><span class="diff-sig">+</span><span class="diff-text">{line}</span></div>
            {/each}
          </div>
        {:else}
          <pre>{JSON.stringify(tool.input, null, 2)}</pre>
        {/if}
      {/if}
      {#if tool.result != null}
        <div class="result-header">
          <span class="result-label">result</span>
          <span class="result-count">{tool.result.total} chars{tool.result.capped ? ' (capped at 2000)' : ''}</span>
        </div>
        <pre class="result">{tool.result.text}</pre>
      {/if}
    </div>
  {/if}
</div>

<style>
  .tool {
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    margin-top: 6px;
    background: var(--bg-secondary);
  }
  .header {
    display: flex; align-items: center; gap: 6px;
    width: 100%; padding: 4px 10px; /* compact UI style */
    background: none; border: none; cursor: pointer;
    color: var(--text-muted); text-align: left;
    font: inherit; font-size: .8rem;
  }
  .header:hover { background: var(--bg-elevated); }
  .icon  { font-size: .9rem; }
  .name  { color: var(--accent-light); font-weight: 500; }
  .sep   { color: var(--text-dim); }
  .arg   { color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 40ch; }
  .spacer { flex: 1; }
  .badge {
    white-space: nowrap;
    font-size: .7rem; padding: 1px 6px; border-radius: 99px;
  }
  .badge.failed { background: #7f1d1d; color: #fee2e2; }
  .command { font-family: monospace; color: var(--text); max-width: none; }
  .badge.running { background: #78350f; color: #fcd34d; }
  .badge.done    { background: #14532d; color: #86efac; }
  :global([data-theme="light"]) .badge.running { background: #fef3c7; color: #92400e; }
  :global([data-theme="light"]) .badge.done    { background: #dcfce7; color: #065f46; }
  .chevron { color: var(--text-dim); font-size: .7rem; }
  .detail {
    border-top: 1px solid var(--border);
    padding: 8px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .permission-command { padding: 4px 12px; }
  .detail pre, .permission-command {
    margin: 0; font: .78rem/1.5 'SF Mono', 'Fira Code', monospace;
    color: var(--text-muted); white-space: pre-wrap; word-break: break-all;
  }
  .result-header {
    display: flex; align-items: center; gap: 8px;
    border-top: 1px solid var(--border);
    padding-top: 6px;
    margin-top: 2px;
  }
  .result-label {
    font-size: .68rem; font-weight: 600; letter-spacing: .05em;
    text-transform: uppercase; color: var(--text-dim);
  }
  .result-count {
    font-size: .68rem; color: var(--text-dim);
  }
  pre.result {
    margin: 0; font: .78rem/1.5 'SF Mono', 'Fira Code', monospace;
    color: var(--text-muted); white-space: pre-wrap; word-break: break-all;
    background: var(--pre-bg); border-radius: 4px; padding: 6px 8px;
  }
  .diff-path {
    font: .75rem/1.4 'SF Mono', 'Fira Code', monospace;
    color: var(--text-dim); margin-bottom: 6px;
    display: flex; align-items: center; gap: 8px;
  }
  .open-file {
    font: .7rem/1 inherit; background: none; border: 1px solid var(--border);
    border-radius: 4px; padding: 1px 6px; cursor: pointer;
    color: var(--accent-light); white-space: nowrap;
  }
  .open-file:hover { border-color: var(--accent); }
  .diff {
    font: .78rem/1.5 'SF Mono', 'Fira Code', monospace;
    border-radius: 4px; overflow: hidden;
  }
  .diff-line {
    display: flex; gap: 6px;
    padding: 0 6px; white-space: pre-wrap; word-break: break-all;
  }
  .diff-line.del { background: #2d0a0a; color: #fca5a5; }
  .diff-line.add { background: #0a2d14; color: #86efac; }
  .diff-sig { user-select: none; opacity: 0.6; min-width: 1ch; }
  .diff-text { flex: 1; }
  :global([data-theme="light"]) .diff-line.del { background: #fde8e8; color: #9b1c1c; }
  :global([data-theme="light"]) .diff-line.add { background: #dcfce7; color: #14532d; }
</style>
