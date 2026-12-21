<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<script>
  import { onMount, onDestroy, untrack } from 'svelte';
  import { get, readable } from 'svelte/store';

  import { makeInlineFilePrompt, HTML_RENDER_PROMPT } from '../../../shared/prompts.js';
  import { messages, lastCost, lastUsage, lastContextUsage, hostStatus, wsOk, colorScheme, highContrast, vibrateOnDone, fontStyle, syntaxTheme, accentColor,
           sessions, currentSessionId, showFileChips, slashRegistry } from '../store.js';
  import { createParser } from './parser.js';
  import { agentName } from './agents.js';
  import { decide } from './commands.js';
  import { getSettings, saveSettings } from '../utils/storage.js';
  import { createRelayBackend } from '../chat/relay-backend.js';
  import { createAcpBackend } from '../chat/acp-backend.js';
  import { remoteAcp, deleteSession, setSessionName } from '../utils/api.js';
  import MessageList from './MessageList.svelte';
  import SessionOptions from './SessionOptions.svelte';
  import ChatInput from './ChatInput.svelte';
  import SessionSidebar from './SessionSidebar.svelte';
  import FileView from './FileView.svelte';
  import DiffView from './DiffView.svelte';
  import Dashboard from './Dashboard.svelte';

  // `local` selects the relay-less host: HTTP history plus ACP live sessions.
  // Remote ACP uses the same workspace with account credentials and E2EE.
  let { token, local = false, accounts = [], activeIdx = 0, encKey = null, keysLoaded = false, onLogout, onSwitch, onAddAccount } = $props();

  let destroyed = false;
  let sysCounter = 0;
  function sysMsg(text) {
    // A backend that owns its sessions' messages keeps notes with them.
    if (backend.note) return backend.note(text);
    messages.update(ms => [...ms, { id: 'sys-' + ++sysCounter, role: 'system', text }]);
  }

  const parser = createParser({ messages, currentSessionId, lastCost, lastUsage, lastContextUsage,
    onContextWindow(cw) { backend.history.setContextWindow(cw); }, slashRegistry });
  const isLocal = untrack(() => local);
  const backend = (isLocal || remoteAcp ? createAcpBackend : createRelayBackend)({
    local: isLocal,
    getToken: () => token,
    parser,
    getEncKey: () => encKey,
    onNavigate: id => switchSession(id),
    onSystem: sysMsg,
    onLogout: () => onLogout?.(),
  });
  const { agents, hostCwd, sendPending } = backend;
  // Only the ACP backend has an outbox.
  const outbox = backend.outbox ?? readable([]);
  const { title: sessionTitle, hasMore: hasMoreHistory } = backend.history;

  // Connect once keys are loaded from IndexedDB (or confirmed absent).
  let connected = false;
  $effect(() => {
    if (keysLoaded && !connected && !destroyed) { connected = true; backend.connect(); }
  });

  $effect(() => { saveSettings('showFileChips', $showFileChips); });

  const username = $derived.by(() => {
    if (local) return '';
    try { return JSON.parse(atob(token.split('.')[1])).username; } catch { return ''; }
  });
  let userMenuOpen = $state(false);
  $effect(() => { saveSettings('vibrate', $vibrateOnDone); });
  $effect(() => {
    if (!userMenuOpen) return;
    function onDocClick(e) {
      if (!e.target.closest('.user-menu-wrap')) userMenuOpen = false;
    }
    document.addEventListener('click', onDocClick, true);
    return () => document.removeEventListener('click', onDocClick, true);
  });

  let sidebarOpen = $state(true);
  let dashboardOpen = $state(false);   // replaces the chat area; the session stays loaded underneath
  $effect(() => { if (window.innerWidth > 640) saveSettings('sidebarOpen', sidebarOpen); });
  let fileViewPath = $state(null);
  let diffViewCommit = $state(null);
  let diffViewFile = $state(null);
  let historyLoading = $state(true);
  let pendingCwd = $state(null);
  let pendingSettings = $state(null);
  let activeAgentId = $derived($currentSessionId === '__new__' || !$currentSessionId
    ? pendingSettings?.agentId ?? $agents[0]?.id
    : $sessions.find(s => s.id === $currentSessionId)?.agentId ?? 'claude');
  let activeAgentName = $derived(agentName($agents, activeAgentId));
  let values = $state({});
  let draft = $derived(!$currentSessionId || $currentSessionId === '__new__');

  function chooseAgent(agentId) {
    pendingSettings = { ...pendingSettings, agentId };
    values = {};
    backend.resetOptions();
  }

  function chooseOption(configId, value) {
    if (draft) values = { ...values, [configId]: value };
    else backend.control(get(currentSessionId), configId === 'model'
      ? {event:'set_model', model:value}
      : {event:'set_config_option', configId, value});
  }

  async function renameSession(id, name) {
    try {
      await setSessionName(id, name, token);
      await backend.refresh?.();
    } catch (error) { sysMsg(error.message); }
  }

  async function removeSession(id) {
    try {
      await deleteSession(id, token);
      await backend.refresh?.();
    } catch (error) { return sysMsg(error.message); }
    if (id !== get(currentSessionId)) return;
    const next = get(sessions).find(s => s.id !== id);
    if (next) handleSelect(next.id);
    else handleNewSession(null);
  }

  // Workspace reads need a session; outside one the local host reads the workspace.
  let filesSessionId = $derived($currentSessionId && $currentSessionId !== '__new__'
    ? $currentSessionId
    : backend.workspaceId ?? $currentSessionId);

  // Each session keeps its own unsent text.
  let drafts = $state({});
  let draftKey = $derived($currentSessionId ?? '__new__');

  let currentAgentState = $derived($sessions.find(s => s.id === $currentSessionId)?.agentState ?? null);
  let currentAgentActive = $derived(!!currentAgentState);
  let ctxBarOpen = $state(false);
  let optionsOpen = $state(false); // agent and model choices, opened from the model name in the drawer
  // ACP restores the selected session from the first list. Until then the
  // composer points at the draft for a new chat, which is about to change.
  let restoring = $derived((isLocal || remoteAcp) && !$agents.length);
  let inputDisabled = $derived(!$wsOk || restoring);
  let inputPlaceholder = $derived(restoring ? 'Loading chats…' : draft
    ? 'Type your first message to start the session…'
    : !$wsOk ? 'Connecting…'
    : $hostStatus !== 'connected' ? 'Waiting for host…'
    : currentAgentActive ? `Message ${activeAgentName}… (/ for commands)` : 'Send to start… (/ for commands)');

  // Hash helpers: format is #username/sessionId (legacy: #sessionId)
  function parseHash() {
    const h = location.hash.slice(1);
    if (!h) return { sessionId: null, file: null };
    const [base, query] = h.split('?');
    const slash = base.indexOf('/');
    const sessionId = (slash >= 0 ? base.slice(slash + 1) : base) || null;
    const file = query ? (new URLSearchParams(query).get('file') || null) : null;
    return { sessionId, file };
  }
  function makeHash(sessionId, filePath = null) {
    const base = '#' + (username ? username + '/' : '') + sessionId;
    return filePath ? base + '?file=' + encodeURIComponent(filePath) : base;
  }

  function onPopState() {
    const { sessionId: id, file } = parseHash();
    if (!id || id === get(currentSessionId)) {
      fileViewPath = file;
      return;
    }
    if (id === 'new') { handleNewSession(null); return; }
    switchSession(id);
    fileViewPath = file;
  }

  // The first session list opens the session in the URL, or the newest one.
  $effect(() => {
    const list = $sessions;
    if (!list.length || get(currentSessionId)) return;
    const { sessionId: hashId, file: hashFile } = parseHash();
    const target = (hashId && hashId !== 'new' && list.find(s => s.id === hashId)) ? hashId : list[0].id;
    history.replaceState(null, '', makeHash(target, hashFile));
    currentSessionId.set(target);
    if (hashFile) fileViewPath = hashFile;
    backend.select(target, null);
  });

  const saveCurrentCache = () => backend.history.save();

  onMount(() => {
    sidebarOpen = window.innerWidth > 640
      ? getSettings('sidebarOpen')
      : false;
    window.addEventListener('beforeunload', saveCurrentCache);
    window.addEventListener('popstate', onPopState);
    historyLoading = false;
  });
  onDestroy(() => {
    destroyed = true;
    window.removeEventListener('beforeunload', saveCurrentCache);
    window.removeEventListener('popstate', onPopState);
    backend.close();
  });

  async function switchSession(id) {
    if (id === get(currentSessionId)) return;
    history.pushState(null, '', makeHash(id));
    fileViewPath = null;
    diffViewCommit = null; diffViewFile = null;
    const previous = get(currentSessionId);
    saveCurrentCache();
    currentSessionId.set(id);
    await backend.select(id, previous);
  }

  function runCodetteCommand(name) {
    const sid = get(currentSessionId);
    switch (name) {
      case 'codette-status': {
        sysMsg(`host: ${get(hostStatus)}  ·  ${local ? 'agent' : 'websocket'}: ${get(wsOk) ? 'connected' : 'disconnected'}`);
        return;
      }
      case 'codette-inline-files': {
        const cwd = get(sessions).find(s => s.id === sid)?.cwd ?? null;
        backend.send(sid, makeInlineFilePrompt(cwd));
        sysMsg('inline file viewer enabled');
        return;
      }
      case 'codette-html-render': {
        backend.send(sid, HTML_RENDER_PROMPT);
        sysMsg('html render enabled');
        return;
      }
    }
  }

  async function handleSend(text) {
    // Clears the draft this text came from, even if another session is shown by then.
    const key = draftKey;
    const clearFn = () => { if (drafts[key]?.trim() === text) drafts[key] = ''; };
    const decision = decide(text, { registry: get(slashRegistry) });
    if (decision.kind === 'codette') { runCodetteCommand(decision.name); clearFn?.(); return; }
    if (decision.kind === 'hint') { sysMsg(decision.text); clearFn?.(); return; }
    if (decision.kind === 'agent_ctl') {
      const sid = get(currentSessionId);
      if (!sid || sid === '__new__') {
        // Before the session exists, a model choice is deferred and applied
        // at session start via codette_settings; other controls need an agent.
        if (decision.event === 'set_model') {
          chooseOption('model', decision.model);
          sysMsg(`model ${decision.model} queued for the new session`);
        } else {
          sysMsg('no active session');
        }
        clearFn?.(); return;
      }
      const { kind: _k, ...ctl } = decision;
      backend.control(sid, ctl);
      // No local ack — the backend reports the result.
      clearFn?.(); return;
    }
    // 'passthrough' and 'message': ordinary user message

    const sid = get(currentSessionId);
    if (!sid || sid === '__new__') {
      if (!get(agents).some(a => a.id === activeAgentId)) {
        sysMsg('Selected agent unavailable. Choose an available agent in New session.');
        return;
      }
      const settings = { ...pendingSettings, agentId: activeAgentId, ...(backend.loadOptions && {values}), ...(values.model && { model: values.model }) };
      backend.send(null, text, clearFn, { settings, cwd: pendingCwd ?? get(hostCwd) });
      return;
    }
    backend.send(sid, text, clearFn);
  }

  function handleSelect(id) {
    dashboardOpen = false;
    fileViewPath = null;
    diffViewCommit = null; diffViewFile = null;
    switchSession(id);
    if (window.innerWidth <= 640) sidebarOpen = false;
  }

  function handleNewSession(cwd, settings = null) {
    dashboardOpen = false;
    pendingCwd = cwd || null;
    pendingSettings = settings;
    values = {};
    fileViewPath = null;
    diffViewCommit = null; diffViewFile = null;
    saveCurrentCache();
    history.pushState(null, '', makeHash('new'));
    currentSessionId.set('__new__');
    backend.startNew();
    if (window.innerWidth <= 640) sidebarOpen = false;
  }

  function handleFileOpen({ path }) {
    fileViewPath = path;
    diffViewCommit = null; diffViewFile = null;
    history.pushState(null, '', makeHash(get(currentSessionId), path));
  }

  function handleDiffOpen({ commit = null, file = null }) {
    diffViewCommit = commit;
    diffViewFile = file;
    fileViewPath = null;
  }
</script>

<div class="layout">
  <header>
    <button class="sidebar-toggle" onclick={() => sidebarOpen = !sidebarOpen}
      title="Toggle sessions" aria-pressed={sidebarOpen}>☰</button>
    <button class="brand" onclick={() => dashboardOpen = !dashboardOpen}
      title={dashboardOpen ? 'Close dashboard' : 'Open dashboard'} aria-pressed={dashboardOpen}>codette</button>
    <span class="session-title">{$sessionTitle}</span>
    <div class="indicators">
      <span class="dot" class:on={$hostStatus === 'connected'}>host</span>
      <span class="dot" class:on={$wsOk}>ws</span>
      <span class="dot ai" class:on={currentAgentActive} class:idle={currentAgentState === 'idle'} title={activeAgentName}>ai</span>
      {#if $lastCost != null}
        <span class="cost">${$lastCost.toFixed(4)}</span>
      {/if}
    </div>
    <div class="user-menu-wrap">
      <button class="user-btn" onclick={() => userMenuOpen = !userMenuOpen}>{local ? 'local' : username} <span class="gear">⚙</span></button>
      {#if userMenuOpen}
        <div class="user-menu">
          {#if !local}
          <div class="menu-section-label">accounts</div>
          <button class="account-active" disabled>{username}</button>
          {#each accounts as acc, i}
            {#if i !== activeIdx}
              <button onclick={() => { userMenuOpen = false; onSwitch?.(i); }}>{acc.username}</button>
            {/if}
          {/each}
          <button onclick={() => { userMenuOpen = false; onAddAccount?.(); }}>+ add account</button>
          <button class="logout-btn" onclick={() => { userMenuOpen = false; onLogout(); }}>logout</button>
          <div class="menu-sep"></div>
          {/if}
          <div class="menu-section-label">settings</div>
          <div class="menu-toggle">
            <span>theme</span>
            <div class="font-pick">
              {#each ['system', 'light', 'dark'] as s}
                <button class="font-btn" class:active={$colorScheme === s}
                  onclick={() => colorScheme.set(s)}>{s}</button>
              {/each}
            </div>
          </div>
          <label class="menu-toggle">
            <span>high contrast</span>
            <input type="checkbox" checked={$highContrast}
              onchange={() => highContrast.update(v => !v)} />
          </label>
          <label class="menu-toggle">
            <span>vibrate on done</span>
            <input type="checkbox" checked={$vibrateOnDone}
              onchange={() => vibrateOnDone.update(v => !v)} />
          </label>
          <label class="menu-toggle">
            <span>file chips in session list</span>
            <input type="checkbox" checked={$showFileChips}
              onchange={() => showFileChips.update(v => !v)} />
          </label>
          <div class="menu-toggle">
            <span>font</span>
            <div class="font-pick">
              {#each ['mono', 'sans', 'serif'] as f}
                <button class="font-btn" class:active={$fontStyle === f}
                  onclick={() => fontStyle.set(f)}>{f}</button>
              {/each}
            </div>
          </div>
          <div class="menu-toggle">
            <span>accent</span>
            <div class="accent-pick">
              <input type="color" value={$accentColor ?? '#cc5500'}
                oninput={e => accentColor.set(e.currentTarget.value)} />
              {#if $accentColor}
                <button class="accent-reset" onclick={() => accentColor.set(null)}>reset</button>
              {/if}
            </div>
          </div>
          <div class="menu-toggle">
            <span>syntax</span>
            <select class="theme-select" value={$syntaxTheme ?? ''}
              onchange={e => syntaxTheme.set(e.currentTarget.value || null)}>
              <option value="">none</option>
              <optgroup label="auto">
                <option value="github">github</option>
                <option value="rose-pine">rose pine</option>
                <option value="solarized">solarized</option>
                <option value="vitesse">vitesse</option>
                <option value="catppuccin">catppuccin</option>
              </optgroup>
              <optgroup label="dark">
                <option value="one-dark-pro">one dark pro</option>
                <option value="nord">nord</option>
                <option value="dracula">dracula</option>
                <option value="tokyo-night">tokyo night</option>
              </optgroup>
              <optgroup label="high contrast auto">
                <option value="github-hc">github hc</option>
              </optgroup>
            </select>
          </div>
        </div>
      {/if}
    </div>
  </header>

  <div class="body">
    {#if sidebarOpen}
      <div class="backdrop" onclick={() => sidebarOpen = false} aria-hidden="true"></div>
    {/if}
    <SessionSidebar
      agents={$agents}
      sessions={$sessions}
      currentId={$currentSessionId}
      open={sidebarOpen}
      hostCwd={$hostCwd}
      sessionId={filesSessionId}
      {token}
      showFileChips={$showFileChips}
      onSelect={handleSelect}
      onDelete={removeSession}
      onRename={renameSession}
      onNewSession={handleNewSession}
      onAgentCtl={({ id, event }) => backend.control(id, { event })}
      onFileOpen={handleFileOpen}
      onDiffOpen={handleDiffOpen}
    />
    {#if dashboardOpen}
      <Dashboard {token} sessions={$sessions}
        onClose={() => dashboardOpen = false}
        onOpen={handleSelect}
        onNew={cwd => handleNewSession(cwd, { inlineFiles: getSettings('inlineFiles'), htmlRender: getSettings('htmlRender') })} />
    {/if}
    <div class="chat" class:hidden={dashboardOpen}>
      {#if diffViewCommit || diffViewFile}
        <DiffView
          sessionId={filesSessionId}
          commit={diffViewCommit}
          file={diffViewFile}
          {token}
          onClose={() => { diffViewCommit = null; diffViewFile = null; }}
        />
      {:else if fileViewPath}
        <FileView
          sessionId={filesSessionId}
          path={fileViewPath}
          {token}
          onClose={() => { fileViewPath = null; history.pushState(null, '', makeHash(get(currentSessionId))); }}
        />
      {/if}
      <div class="chat-main" class:hidden={fileViewPath || diffViewCommit || diffViewFile}>
        <MessageList agentLabel={activeAgentName} hostStatus={$hostStatus} {historyLoading} sessionId={$currentSessionId} {token} onOpenFile={path => handleFileOpen({ path })} hasMoreHistory={$hasMoreHistory} onLoadEarlier={() => backend.history.loadEarlier()} onRespond={(...a) => backend.respond(...a)} />
      </div>
      {#if $outbox.length}
        <!-- Not part of the transcript: the agent has not read these yet. -->
        <ul class="outbox" aria-label="Messages waiting for the agent">
          {#each $outbox as m (m.key)}
            <li class:failed={m.error}>
              <span class="outbox-text">{m.text}</span>
              {#if m.error}
                <span class="outbox-state">{m.error}</span>
                <button onclick={() => backend.retryOutbox(m.key)}>Retry</button>
                <button onclick={() => { const text = backend.editOutbox(m.key); if (text != null) drafts[draftKey] = text; }}>Edit</button>
              {:else}
                <span class="outbox-state">waiting for the agent</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      <div class="ctx-shell" class:ctx-open={ctxBarOpen}
        style={$lastContextUsage ? `--ctx-pct:${Math.min(100, $lastContextUsage.used / $lastContextUsage.total * 100).toFixed(1)}%` : '--ctx-pct:0%'}>
        <div class="ctx-above">
          <div class="ctx-above-inner">
            <button class="model-toggle" aria-expanded={optionsOpen} title="Choose agent and model"
              onclick={() => optionsOpen = !optionsOpen}>{$lastContextUsage?.model ?? 'model'}</button>
            <span class="ctx-sep">·</span>
            {#if $lastContextUsage}
              ctx <em>{Math.round($lastContextUsage.used / 1000)}k / {Math.round($lastContextUsage.total / 1000)}k</em>
              {#if $lastContextUsage.out}
                <span class="ctx-sep">·</span> last out: <em>{($lastContextUsage.out / 1000).toFixed(1)}k</em>
              {/if}
              {#if $lastContextUsage.cacheRead && $lastContextUsage.used}
                <span class="ctx-sep">·</span> input cache: <em>{Math.round($lastContextUsage.cacheRead / $lastContextUsage.used * 100)}%</em>
              {/if}
            {:else}
              <span class="ctx-dim">no data yet — complete a turn first</span>
            {/if}
          </div>
        </div>
        <ChatInput
          agentId={activeAgentId}
          {restoring}
          disabled={inputDisabled || $sendPending}
          bind:value={() => drafts[draftKey] ?? '', v => drafts[draftKey] = v}
          placeholder={inputPlaceholder}
          sendLabel={$sendPending ? '…' : currentAgentActive ? 'send' : 'send & start'}
          onSend={handleSend}
        >
          {#snippet header()}
            {#key draftKey + ':' + activeAgentId}
              {#if optionsOpen}<SessionOptions {backend} agents={$agents} agentId={activeAgentId} {draft}
                sessionId={draft ? undefined : $currentSessionId} cwd={draft ? pendingCwd : null}
                {values} {chooseOption} {chooseAgent} />{/if}
            {/key}
          {/snippet}
        </ChatInput>
        <button class="ctx-strip" onclick={() => ctxBarOpen = !ctxBarOpen} title="Token usage"></button>
      </div>
    </div>
  </div>
</div>

<style>
  .layout { display: flex; flex-direction: column; height: 100svh; }
  .body { display: flex; flex: 1; overflow: hidden; position: relative; }
  .chat { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
  .chat-main { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
  .chat-main.hidden, .chat.hidden { display: none; }

  .backdrop { display: none; }
  @media (max-width: 640px) {
    .backdrop {
      display: block;
      position: absolute; inset: 0; z-index: 40;
      background: rgba(0,0,0,.35);
    }
  }

  header {
    display: flex; align-items: center; gap: 12px;
    padding: 8px 16px;
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .sidebar-toggle {
    background: none; border: none; color: var(--text-dim);
    cursor: pointer; font: inherit; font-size: 1rem;
    padding: 0 4px; line-height: 1; flex-shrink: 0;
  }
  .sidebar-toggle:hover { color: var(--text-muted); }
  .sidebar-toggle[aria-pressed="true"] { color: var(--accent); }
  .brand {
    color: var(--accent); font-weight: 600; font-size: .88rem;
  }
  button.brand { background: none; border: none; padding: 0; cursor: pointer; font-family: inherit; }
  button.brand:hover, button.brand[aria-pressed="true"] { color: var(--accent-light); text-decoration: underline; text-underline-offset: 3px; }
  .session-title {
    flex: 1; text-align: center;
    font-size: .78rem; color: var(--text-dim);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    min-width: 0;
  }
  .indicators { display: flex; align-items: center; gap: 8px; }
  .dot { font-size: .72rem; color: var(--text-dim); }
  .dot.on { color: var(--status-ok); }
  .dot.ai.on { color: var(--accent-light); }
  .dot.ai.idle { color: var(--status-ok); }
  .cost { font-size: .72rem; color: var(--text-dim); }
  .user-menu-wrap { position: relative; }
  .user-btn {
    background: none; border: none; color: var(--text-dim);
    cursor: pointer; font: inherit; font-size: .72rem; padding: 0;
    display: flex; align-items: center; gap: 5px;
  }
  .user-btn:hover { color: var(--text-muted); }
  .gear { color: var(--text); font-size: 1rem; line-height: 1; }
  .user-menu {
    position: absolute; right: 0; top: calc(100% + 6px);
    background: var(--bg-elevated); border: 1px solid var(--border);
    border-radius: 6px; padding: 6px; min-width: 200px;
    box-shadow: 0 6px 20px rgba(0,0,0,.4); z-index: 100;
  }
  .menu-section-label {
    font-size: .65rem; color: var(--text-dim); text-transform: uppercase;
    letter-spacing: .06em; padding: 4px 8px 2px; user-select: none;
  }
  .user-menu button {
    display: block; width: 100%; text-align: left;
    background: none; border: none; color: var(--text-muted);
    cursor: pointer; font: inherit; font-size: .82rem;
    padding: 6px 10px; border-radius: 4px;
  }
  .user-menu button:hover:not(:disabled) { background: var(--bg-secondary); color: var(--text); }
  .user-menu .account-active { color: var(--text); font-weight: 600; cursor: default; }
  .user-menu .logout-btn { color: var(--text-dim); }
  .menu-sep { height: 1px; background: var(--border); margin: 5px 4px; }
  .menu-toggle {
    display: flex; align-items: center; justify-content: space-between;
    padding: 6px 10px; border-radius: 4px; cursor: pointer;
    font-size: .82rem; color: var(--text-muted);
  }
  .menu-toggle:hover { background: var(--bg-secondary); color: var(--text); }
  .menu-toggle input[type="checkbox"] { accent-color: var(--accent); width: 15px; height: 15px; cursor: pointer; }
  .font-pick {
    display: flex; border: 1px solid var(--border); border-radius: 3px; overflow: hidden;
    margin-left: 12px;
  }
  .font-btn {
    background: none; border: none; border-right: 1px solid var(--border);
    color: var(--text-muted); font: inherit; font-size: .68rem;
    padding: 2px 7px; cursor: pointer; transition: background .1s, color .1s;
    min-width: 34px; text-align: center;
  }
  .font-btn:last-child { border-right: none; }
  .font-btn:hover { background: var(--bg-secondary); color: var(--text); }
  .font-btn.active { background: var(--accent); color: #fff; }
  .accent-pick { display: flex; align-items: center; gap: 6px; margin-left: 12px; }
  .accent-pick input[type="color"] {
    width: 28px; height: 20px; padding: 0; border: 1px solid var(--border);
    border-radius: 3px; background: none; cursor: pointer;
  }
  .accent-reset {
    background: none; border: none; color: var(--text-dim); font: inherit;
    font-size: .68rem; cursor: pointer; padding: 0;
  }
  .accent-reset:hover { color: var(--text-muted); }
  .theme-select {
    background: var(--bg-secondary); border: 1px solid var(--border);
    border-radius: 3px; color: var(--text-muted); font: inherit;
    font-size: .72rem; padding: 2px 4px; cursor: pointer;
    margin-left: 12px;
  }
  .theme-select:hover { border-color: var(--accent); color: var(--text); }

  .ctx-shell { position: relative; }
  .ctx-shell :global(.wrap) { padding-left: 22px; }

  .ctx-above { overflow: hidden; max-height: 0; transition: max-height .18s ease; }
  .ctx-shell.ctx-open .ctx-above { max-height: 30px; }
  .ctx-above-inner {
    display: flex; align-items: baseline; gap: 5px; flex-wrap: nowrap;
    padding: 3px 16px 3px 22px; border-bottom: 1px solid var(--border);
    font: .62rem/1 monospace; color: var(--text-dim); justify-content: flex-end;
  }
  .ctx-above-inner em { color: var(--accent-light); font-style: normal; }
  .model-toggle {
    background: none; border: none; padding: 0; cursor: pointer;
    font: inherit; color: var(--accent-light);
  }
  .model-toggle:hover, .model-toggle[aria-expanded="true"] { text-decoration: underline; }
  .ctx-sep { color: var(--border); margin: 0 2px; }
  .ctx-dim { font-style: italic; }

  .outbox {
    list-style: none; margin: 0; padding: 4px 12px; display: flex; flex-direction: column; gap: 4px;
    border-top: 1px solid var(--border); background: var(--bg-secondary);
  }
  .outbox li { display: flex; align-items: baseline; gap: 8px; min-width: 0; color: var(--text-muted); }
  .outbox-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .outbox-state { flex: none; font-size: 0.85em; font-style: italic; color: var(--text-dim); }
  .outbox li.failed .outbox-state { color: var(--accent); font-style: normal; }
  .outbox button {
    flex: none; background: none; border: 1px solid var(--border); border-radius: 4px;
    color: var(--text); cursor: pointer; padding: 0 6px; font: inherit; font-size: 0.85em;
  }

  .ctx-strip {
    position: absolute; left: 0; top: 0; bottom: 0; width: 16px;
    background: none; border: none; cursor: pointer; padding: 0;
    display: flex; align-items: stretch;
  }
  .ctx-strip::before {
    content: ''; width: 6px;
    background: linear-gradient(to top, var(--accent) var(--ctx-pct, 0%), var(--bg-elevated) var(--ctx-pct, 0%));
    opacity: .55; transition: opacity .15s;
  }
  .ctx-strip:hover::before { opacity: 1; }
  .ctx-shell.ctx-open .ctx-strip::before { opacity: 1; }

</style>
