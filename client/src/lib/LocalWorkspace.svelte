<!-- SPDX-License-Identifier: Apache-2.0 -->
<script>
  import { fetchSessions, fetchHistory } from '../utils/api.js';
  import FileExplorer from './FileExplorer.svelte';
  import GitLog from './GitLog.svelte';
  import FileView from './FileView.svelte';
  import DiffView from './DiffView.svelte';

  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get('token') ?? sessionStorage.getItem('codette.local');
  if (params.has('token')) history.replaceState(null, '', location.pathname);

  let archive = $state(null);
  let error = $state('');
  let selected = $state(null);
  let preview = $state(null);
  let transcript = $state([]);
  let offset = $state(0);
  let loading = $state(false);
  let pageError = $state('');

  async function openWorkspace() {
    try {
      if (!token) throw new Error('Missing token');
      archive = await fetchSessions(token);
      sessionStorage.setItem('codette.local', token);
    } catch {
      sessionStorage.removeItem('codette.local');
      error = 'Open the private link printed by the running Codette host.';
    }
  }
  openWorkspace();

  function textOnly(line) {
    let event;
    try { event = JSON.parse(line); } catch { return []; }
    if (!['assistant', 'user'].includes(event?.type)) return [];
    const content = event.message?.content;
    const text = Array.isArray(content)
      ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
      : content;
    return typeof text === 'string' && text ? [{ role: event.type, text }] : [];
  }

  let revision = 0;
  async function read(session, earlier = false) {
    const request = ++revision;
    preview = null;
    selected = session;
    loading = true;
    pageError = '';
    if (!earlier) transcript = [];
    const limit = earlier ? Math.min(offset, 100) : 100;
    try {
      const page = await fetchHistory(session.id, { limit, offset: earlier ? offset - limit : null }, token);
      if (request !== revision) return;
      offset = earlier ? offset - limit : Math.max(0, page.totalLines - page.lines.length);
      transcript = [...page.lines.flatMap(textOnly), ...transcript];
    } catch {
      if (request === revision) pageError = 'Could not load this conversation.';
    } finally {
      if (request === revision) loading = false;
    }
  }
</script>

{#if archive}
  <header>
    <strong>Codette</strong>
    <span title={archive.hostCwd}>{archive.hostCwd}</span>
    <small>Local workspace</small>
  </header>
  <div class="workspace">
    <aside>
      <FileExplorer sessionId="workspace" sessionCwd={archive.hostCwd} {token} onFileOpen={file => preview = file} />
      <GitLog sessionId="workspace" sessionCwd={archive.hostCwd} {token} onDiffOpen={diff => preview = diff} />
      <h2>Saved conversations</h2>
      {#each archive.sessions as session}
        <button class:active={selected?.id === session.id && !preview} onclick={() => read(session)}>
          {session.name || session.title || session.id}
        </button>
      {:else}
        <p>No saved conversations here.</p>
      {/each}
    </aside>
    <main>
      {#if preview}
        {#key preview}
          {#if preview.path}
            <FileView {...preview} {token} onClose={() => preview = null} />
          {:else}
            <DiffView {...preview} {token} onClose={() => preview = null} />
          {/if}
        {/key}
      {:else if selected}
        {#key selected.id}
          <article>
            <h1>{selected.name || 'Saved conversation'}</h1>
            <p>{new Date(selected.ts).toLocaleString()}</p>
            {#if pageError}<p>{pageError}</p>
            {:else if loading}<p>Loading…</p>
            {:else if offset}<button onclick={() => read(selected, true)}>Load earlier messages</button>
            {/if}
            {#each transcript as message}
              <h2>{message.role === 'user' ? 'You' : 'Assistant'}</h2>
              <div class="message">{message.text}</div>
            {:else}
              {#if !loading && !pageError}<p>No text messages on this page.</p>{/if}
            {/each}
          </article>
        {/key}
      {:else}
        <section>
          <h1>{archive.hostCwd.split('/').pop() || '/'}</h1>
          <p>Browse files, Git changes and saved conversations.</p>
          {#if archive.chatCommand}<p>For live chat, run <code>{archive.chatCommand}</code> in this workspace.</p>{/if}
        </section>
      {/if}
    </main>
  </div>
{:else}
  <section><h1>Codette</h1><p>{error || 'Opening workspace…'}</p></section>
{/if}

<style>
  :global(#app:has(.workspace)) {
    --text-muted: #aaa;
    --text-dim: #999;
    --accent-light: #ff9148;
    font-family: system-ui, sans-serif;
    font-size: 15px;
  }
  header { display:flex; align-items:center; padding:14px 18px; gap:18px; border-bottom:1px solid var(--border); }
  header strong { font-size:1.04rem; color:var(--accent-light); }
  header span, code, .message { font-family:ui-monospace, "JetBrains Mono", monospace; font-size:.89rem; }
  code { color:var(--accent-light); }
  header small::before { content:""; display:inline-block; width:7px; height:7px; border-radius:50%; background:#74c4a5; margin-right:8px; }
  header span, button { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  header small { margin-left:auto; white-space:nowrap; }
  .workspace { display:grid; grid-template-columns:clamp(230px, 25vw, 360px) minmax(0,1fr); flex:1; min-height:0; }
  aside { background:var(--bg-secondary); border-right:1px solid var(--border); overflow:auto; }
  main { display:flex; min-height:0; overflow:hidden; }
  section { margin:auto; padding:24px; }
  article { width:100%; overflow:auto; padding:clamp(16px, 5vw, 64px); overflow-wrap:anywhere; }
  h1 { font-size:1.2rem; line-height:1.5; overflow-wrap:anywhere; }
  h2 { color:var(--text-muted); font-size:.72rem; text-transform:uppercase; letter-spacing:.06em; margin:22px 0 8px; }
  aside h2 { padding:0 12px; }
  p, header span, header small { color:var(--text-muted); line-height:1.6; }
  p { margin-top:10px; }
  aside p { padding:0 12px; font-size:.8rem; }
  button { background:none; border:0; font:inherit; font-size:.875rem; text-align:left; padding:9px 12px; color:var(--text); cursor:pointer; max-width:100%; }
  aside button { width:100%; }
  article button { margin-top:12px; border:1px solid var(--border); border-radius:6px; }
  button:hover, button.active { background:var(--bg-elevated); color:var(--accent-light); }
  .message { line-height:1.65; white-space:pre-wrap; max-width:86ch; }
  @media(max-width:650px) {
    .workspace { grid-template-columns:1fr; grid-template-rows:minmax(110px, 30vh) minmax(0, 1fr); }
    aside { border-bottom:1px solid var(--border); }
    header span { display:none; }
  }
</style>
