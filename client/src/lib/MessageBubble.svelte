<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<script>
  import { messageBlocks, fileSpec } from '../utils/markdown.js';
  import { mermaidRender } from '../utils/mermaid-action.js';
  import InlineFile from './InlineFile.svelte';
  import HtmlRender from './HtmlRender.svelte';
  import { syntaxHighlight } from '../utils/syntax-highlight-action.js';
  import { fmtTime } from '../utils/time.js';
  import { effectiveSyntaxTheme } from '../store.js';
  import ToolBlock from './ToolBlock.svelte';
  import QuestionBlock from './QuestionBlock.svelte';
  import TodoBlock from './TodoBlock.svelte';
  import PermissionBlock from './PermissionBlock.svelte';
  import PlanBlock from './PlanBlock.svelte';
  import PendingRequest from './PendingRequest.svelte';
  let { msg, agentLabel, isStreaming = false, sessionId = null, token = null, onOpenFile = null, onRespond = null } = $props();
  // Transcript updates can replace msg objects even for unchanged messages.
  const text = $derived(msg.role === 'assistant' ? msg.text : '');
  const blocks = $derived(messageBlocks(text));
</script>

{#if msg.role === 'system'}
  <p class="sys">{msg.text}{#if msg.action} <button class="sys-action" onclick={msg.action.run}>{msg.action.label}</button>{/if}</p>

{:else if msg.role === 'tool'}
  {#if msg.kind === 'todo'}
    <TodoBlock {msg} />
  {:else if msg.kind === 'question'}
    <QuestionBlock {msg} onRespond={msg.toolUseId ? onRespond : null} />
  {:else if msg.kind === 'plan'}
    <PlanBlock {msg} onRespond={msg.toolUseId ? onRespond : null} {onOpenFile} />
  {:else if msg.kind === 'form'}
    <PendingRequest {msg} {onRespond} />
  {:else if msg.kind === 'permission'}
    <PermissionBlock {msg} {onRespond} {onOpenFile} />
  {:else if msg.toolUseId && (!msg.resolved || msg.decision === 'denied')}
    <PermissionBlock {msg} {onRespond} {onOpenFile} />
  {:else}
    <div class="tool-row">
      <span class="label">⚙</span>
      <ToolBlock tool={msg} running={msg.running} {onOpenFile} />
    </div>
  {/if}

{:else}
  <div class="row {msg.role}">
    <span class="label">{msg.role === 'user' ? 'you' : agentLabel}{#if msg.commentary}<span class="msg-time">Commentary</span>{/if}{#if msg.ts}<span class="msg-time">{fmtTime(msg.ts)}</span>{/if}</span>
    <div class="body">
      {#if msg.role === 'user'}
        <p class="user-text">{msg.text}</p>
      {:else}
        <div class="prose">
          {#each blocks as block, index (index)}
            {#if block.kind === 'prose'}
              <div use:syntaxHighlight={{ theme: $effectiveSyntaxTheme, streaming: isStreaming, html: block.html }}>
                {@html block.html}
              </div>
            {:else if block.kind === 'pending'}
              {#if isStreaming}
                <span class="pending-block">{block.lang}…</span>
              {:else}
                <pre><code>{block.text}</code></pre>
              {/if}
            {:else}
              {#key block.text}
                {#if block.kind === 'sourcefile'}
                  {@const file = fileSpec(block.text)}
                  {#if file.path}
                    <InlineFile {...file} {sessionId} {token} messageTime={msg.ts ?? null}
                      onOpenFile={onOpenFile ? () => onOpenFile(file.path) : null} />
                  {/if}
                {:else if block.kind === 'htmlrender'}
                  <HtmlRender html={block.text} />
                {:else if block.kind === 'mermaid'}
                  <div use:mermaidRender><div class="mermaid">{block.text}</div></div>
                {/if}
              {/key}
            {/if}
          {/each}
          {#if isStreaming}<span class="cur">▌</span>{/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .sys {
    text-align: center; color: var(--text-dim);
    font-size: .78rem; font-style: italic; margin: 2px 0;
  }
  .sys-action {
    font: inherit; font-style: normal; color: var(--accent-light, var(--accent));
    background: none; border: 1px solid var(--border); border-radius: 5px;
    padding: 0 8px; margin-left: 6px; cursor: pointer;
  }

  .tool-row {
    display: flex; gap: 8px; align-items: flex-start;
  }
  .tool-row .label {
    /* compact UI style */ font-size: .65rem; flex-shrink: 0;
    /* compact UI style */ padding-top: 4px; text-align: right; color: var(--text-dim);
  }
  .tool-row :global(.tool) { flex: 1; margin-top: 0; }

  .row { display: flex; flex-direction: column; gap: 3px; }
  .row.user { padding-top: 16px; }
  .label { font-size: .72rem; color: var(--text-dim); display: flex; align-items: baseline; gap: 5px; }
  .row.user .label      { color: var(--user-color); }
  .row.assistant .label { color: var(--accent-light); }
  .msg-time { font-size: .6rem; color: var(--text-muted); font-weight: 400; }

  .user-text {
    color: var(--text); background: var(--bg-elevated); line-height: 1.5;
    white-space: pre-wrap; word-break: break-word; margin: 0;
    border: 1px solid var(--accent);
    border-radius: 4px; padding: 7px 10px;
    font-family: var(--chat-font);
  }

  .prose { color: var(--text); line-height: 1.35; /* compact UI style */ font-family: var(--chat-font); }
  .prose :global(p)            { margin: 0 0 .6em; }
  .prose :global(p:last-child) { margin-bottom: 0; }
  .prose :global(h1),.prose :global(h2),.prose :global(h3),
  .prose :global(h4),.prose :global(h5),.prose :global(h6) {
    font-weight: 600; color: var(--text); margin: 1em 0 .3em; line-height: 1.3;
  }
  .prose :global(h1) { font-size: 1.1em; }
  .prose :global(h2) { font-size: 1.0em; }
  .prose :global(h3) { font-size: .95em; }
  .prose :global(code) {
    background: var(--bg-elevated);
    border-radius: 3px; padding: 1px 5px;
    font-size: .88em; color: var(--accent-light); font-family: monospace;
  }
  .prose :global(pre:not(.sf-pre)) {
    position: relative;
    background: var(--bg-elevated); border: 1px solid var(--border);
    border-radius: 5px; padding: 10px 14px; overflow-x: auto; margin: .5em 0;
    font-family: monospace;
  }
  .prose :global(.copy-btn) {
    position: absolute; top: 6px; right: 6px;
    padding: 2px 7px; font-size: 11px; font-family: var(--font-ui, sans-serif);
    background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 4px;
    color: var(--text-muted); cursor: pointer;
    opacity: 0; transition: opacity .15s;
  }
  .prose :global(pre:hover .copy-btn) { opacity: 1; }
  .prose :global(.copy-btn:hover)     { color: var(--text); }
  .prose :global(pre code) { background: none; border: none; padding: 0; color: var(--text); font-size: .88em; }
  .prose :global(ul),.prose :global(ol) { padding-left: 1.5em; margin: .4em 0; }
  .prose :global(li)    { margin: .2em 0; }
  .prose :global(blockquote) {
    border-left: 3px solid var(--border); margin: .5em 0;
    padding: .1em 0 .1em .9em; color: var(--text-muted);
  }
  .prose :global(a)     { color: var(--accent-light); text-decoration: none; }
  .prose :global(a:hover) { text-decoration: underline; }
  .prose :global(strong){ color: var(--text); font-weight: 600; }
  .prose :global(em)    { color: var(--text-muted); }
  .prose :global(hr)    { border: none; border-top: 1px solid var(--border); margin: .8em 0; }
  .prose :global(table) { border-collapse: collapse; width: 100%; margin: .5em 0; font-size: .88em; }
  .prose :global(th),.prose :global(td) { border: 1px solid var(--border); padding: 4px 10px; }
  .prose :global(th)    { background: var(--bg-elevated); color: var(--text-muted); }
  .prose :global(.math-block) { margin: .5em 0; }
  .prose :global(.katex-display) { margin: 0; overflow: auto hidden; padding-bottom: .15em; }
  .cur { color: var(--accent); animation: blink .7s step-end infinite; }
  @keyframes blink { 50% { opacity: 0; } }
</style>
