<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<script>
  import { onMount, onDestroy } from 'svelte';
  import { get } from 'svelte/store';

  import { makeInlineFilePrompt, HTML_RENDER_PROMPT } from '../../../shared/prompts.js';
  import { messages, lastCost, lastUsage, lastContextUsage, hostStatus, wsOk, colorScheme, highContrast, vibrateOnDone, fontStyle, syntaxTheme, accentColor,
           sessions, currentSessionId, sessionData, showFileChips, slashRegistry, modelRegistry } from '../store.js';
  import { createParser } from './parser.js';
  import { agentName, legacyAgents } from './agents.js';
  import { decide } from './commands.js';
  import { fetchHistory, deleteSession } from '../utils/api.js';
  import { refreshToken } from '../utils/auth-refresh.js';
  import { getHistory, saveHistory, removeHistory, hasHistory, getSettings, saveSettings } from '../utils/storage.js';
  import { wtrace } from '../utils/trace.js';
  import { encrypt, decrypt } from '../utils/crypto.js';
  import MessageList from './MessageList.svelte';
  import ChatInput from './ChatInput.svelte';
  import SessionSidebar from './SessionSidebar.svelte';
  import FileView from './FileView.svelte';
  import DiffView from './DiffView.svelte';
  import Dashboard from './Dashboard.svelte';

  let { token, accounts = [], activeIdx = 0, encKey = null, keysLoaded = false, onLogout, onSwitch, onAddAccount } = $props();

  // Connect WS once keys are loaded from IndexedDB (or confirmed absent).
  $effect(() => {
    if (keysLoaded && !ws && !destroyed) connect();
  });

  $effect(() => { saveSettings('showFileChips', $showFileChips); });

  function resolvePath(p, cwd) {
    if (!p || p.startsWith('/')) return p;
    if (!cwd) return p;
    const base = cwd.endsWith('/') ? cwd : cwd + '/';
    const parts = (base + p).split('/').filter(Boolean);
    const out = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return '/' + out.join('/');
  }

  function extractFilesFromLines(lines, cwd = null) {
    const files = new Map(); // path → last-seen line index
    const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit']);
    // Find last compact_boundary; only scan lines after it
    let start = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const ev = JSON.parse(lines[i]);
        if (ev.type === 'system' && ev.subtype === 'compact_boundary') { start = i + 1; break; }
      } catch {}
    }
    for (let i = start; i < lines.length; i++) {
      try {
        const ev = JSON.parse(lines[i]);
        if (ev.type !== 'assistant') continue;
        const content = ev.message?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          if (block.type === 'tool_use' && FILE_TOOLS.has(block.name)) {
            const raw = block.input?.file_path ?? block.input?.notebook_path;
            const p = resolvePath(raw, cwd);
            if (p) files.set(p, i);
          } else if (block.type === 'text' && block.text) {
            const re = /```sourcefile\r?\n([^\r\n:]+)/g;
            let m;
            while ((m = re.exec(block.text)) !== null) {
              const p = resolvePath(m[1].trim(), cwd);
              if (p) files.set(p, i);
            }
          }
        }
      } catch {}
    }
    return [...files.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
  }

  function updateSessionFiles(id, lines) {
    const cwd = get(sessions).find(s => s.id === id)?.cwd ?? null;
    const files = extractFilesFromLines(lines, cwd);
    sessions.update(list => list.map(s => s.id === id ? { ...s, files } : s));
  }

  const username = $derived.by(() => {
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

  let storedContextWindow = null;
  const parser = createParser({ messages, currentSessionId, lastCost, lastUsage, lastContextUsage,
    onContextWindow(cw) { storedContextWindow = cw; }, slashRegistry });

  let ws;
  let destroyed = false;
  let sysCounter = 0;

  let sidebarOpen = $state(true);
  let dashboardOpen = $state(false);   // replaces the chat area; the session stays loaded underneath
  $effect(() => { if (window.innerWidth > 640) saveSettings('sidebarOpen', sidebarOpen); });
  let hostCwd = $state(null);
  let fileViewPath = $state(null);
  let diffViewCommit = $state(null);
  let diffViewFile = $state(null);
  let historyLoading = $state(true);
  let currentLines = $state([]);   // raw jsonl lines for current session (for cache writes)
  let lineCount = $state(0);       // server totalLines at last fetch + live lines since; offset for next incremental fetch
  let rawLinesLoaded = $state(0);  // raw lines loaded including filtered (ai-title etc.) — used for earlier-history offset
  let loadingEarlier = false;      // guard against concurrent earlier-batch fetches
  let sessionTitle = $state('');
  let awaitingNewSession = false;
  const pendingPerms = new Map(); // toolUseId → permFields; drained after commitTool
  let pendingCwd = null;
  let pendingSettings = $state(null);
  let agents = $state(legacyAgents);
  let activeAgentId = $derived($currentSessionId === '__new__' || !$currentSessionId
    ? pendingSettings?.agentId ?? agents[0]?.id
    : $sessions.find(s => s.id === $currentSessionId)?.agentId ?? 'claude');
  let activeAgentName = $derived(agentName(agents, activeAgentId));
  let pendingModel = null;   // /model picked before the session exists

  let currentAgentState = $derived($sessions.find(s => s.id === $currentSessionId)?.agentState ?? null);
  let currentAgentActive = $derived(!!currentAgentState);
  let sendPending = $state(false);
  let pendingClearFn = null;
  let pendingEchoTimer = null;
  let ctxBarOpen = $state(false);
  let inputDisabled = $derived(!$wsOk);
  let inputPlaceholder = $derived($currentSessionId === '__new__'
    ? 'Type your first message to start the session…'
    : !$wsOk
      ? 'Connecting…'
      : $hostStatus !== 'connected'
        ? 'Waiting for host…'
        : currentAgentActive
          ? `Message ${activeAgentName}… (/ for commands)`
          : 'Send to start… (/ for commands)');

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
  function parseHashSessionId() { return parseHash().sessionId; }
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

  onMount(async () => {
    sidebarOpen = window.innerWidth > 640
      ? getSettings('sidebarOpen')
      : false;
    window.addEventListener('beforeunload', saveCurrentCache);
    window.addEventListener('popstate', onPopState);
    console.debug('[history] onMount: calling initSessions');
    await initSessions();
    console.debug('[history] onMount: initSessions done, historyLoading=false');
    historyLoading = false;
    // Connect once keysLoaded is true (via $effect above). If already loaded at mount, $effect fires immediately.
  });
  onDestroy(() => {
    destroyed = true;
    saveCurrentCache();
    window.removeEventListener('beforeunload', saveCurrentCache);
    window.removeEventListener('popstate', onPopState);
    ws?.close();
  });

  const dedupById = arr => [...new Map(arr.map(s => [s.id, s])).values()];

  async function initSessions() {
    // Sessions arrive via WS (session_list message) — nothing to do here.
    // The WS handler restores from hash once the list arrives.
  }


  function saveCurrentCache() {
    const id = get(currentSessionId);
    if (!id || currentLines.length === 0) return;
    const r = saveHistory(id, { lines: currentLines, lineCount, title: sessionTitle, contextWindow: storedContextWindow });
    console.debug('[history] saveCurrentCache:', id, r.lines, 'lines,', (r.bytes/1024).toFixed(1), 'KB', r.summarized ? '(summarized)' : '', r.evicted ? `evicted:${r.evicted}` : '', r.stored ? 'ok' : 'FAILED');
  }

  async function loadSessionHistory(id) {
    if (!id || id === '__new__') return;
    const cached = getHistory(id);
    console.debug('[history] loadSessionHistory', id, '— cache:', cached ? cached.lines.length + ' lines (lineCount=' + cached.lineCount + ')' : 'none');
    if (cached) {
      if (cached.title) sessionTitle = cached.title;
      if (cached.contextWindow) storedContextWindow = cached.contextWindow;
      lineCount = cached.lineCount;
      rawLinesLoaded = cached.lineCount; // cache represents all raw lines up to lineCount
      applyHistoryLines(cached.lines);
    }
    await fetchAndApplyHistory(id, cached);
  }

  const LOAD_LIMIT = 200;
  const BATCH_SIZE = 400;

  async function fetchAndApplyHistory(id, cached) {
    try {
      const offset = cached ? cached.lineCount : null;
      const fetchParams = offset != null ? { offset } : { limit: LOAD_LIMIT };
      console.debug('[history] fetchAndApplyHistory', id, '—', fetchParams);
      const data = await fetchHistory(id, fetchParams, token);
      const lines = data.lines ?? [];
      console.debug('[history] fetchAndApplyHistory: got', lines.length, 'lines, incremental=', data.incremental, 'totalLines=', data.totalLines);

      if (data.incremental && cached) {
        if (lines.length === 0) {
          if (data.totalLines !== undefined && cached.lineCount > data.totalLines) {
            console.warn('[history] fetchAndApplyHistory: cache lineCount', cached.lineCount, '> server totalLines', data.totalLines, '— re-fetching full');
            await fetchAndApplyHistory(id, null);
          } else {
            lineCount = data.totalLines ?? cached.lineCount;
          }
          return;
        }
        const merged = [...cached.lines, ...lines];
        lineCount = data.totalLines;
        rawLinesLoaded = data.totalLines; // incremental: cache + new = everything
        applyHistoryLines(merged);
        saveHistory(id, { lines: merged, lineCount: data.totalLines, title: sessionTitle, contextWindow: storedContextWindow });
      } else {
        if (lines.length === 0 && currentLines.length > 0) {
          // Live lines arrived during fetch — don't overwrite them with empty history
          lineCount = data.totalLines + currentLines.length;
          rawLinesLoaded = lineCount;
        } else {
          lineCount = data.totalLines;
          rawLinesLoaded = lines.length; // non-incremental: only fetched tail
          applyHistoryLines(lines);
        }
        saveHistory(id, { lines: currentLines, lineCount, title: sessionTitle, contextWindow: storedContextWindow });
      }
    } catch (e) { console.error('fetchAndApplyHistory:', e); }
  }

  async function loadEarlierHistory() {
    const id = get(currentSessionId);
    if (!id || id === '__new__' || loadingEarlier) return;
    const startLine = lineCount - rawLinesLoaded;
    if (startLine <= 0) return;
    loadingEarlier = true;
    try {
      const offset = Math.max(0, startLine - BATCH_SIZE);
      const limit = startLine - offset;
      console.debug('[history] loadEarlierHistory: fetching offset=', offset, 'limit=', limit);
      const data = await fetchHistory(id, { offset, limit }, token);
      const batch = data.lines ?? [];
      if (batch.length === 0) return;
      console.debug('[history] loadEarlierHistory: prepending', batch.length, 'lines');
      rawLinesLoaded += batch.length;
      applyHistoryLines([...batch, ...currentLines]);
      // lineCount unchanged — prepend doesn't change server file size
    } catch (e) { console.error('loadEarlierHistory:', e); }
    finally { loadingEarlier = false; }
  }

  function applyHistoryLines(lines) {
    const filtered = [];
    for (const line of lines) {
      try { const ev = JSON.parse(line); if (ev.type === 'ai-title') { if (ev.aiTitle) sessionTitle = ev.aiTitle; continue; } } catch {}
      filtered.push(line);
    }
    currentLines = filtered;
    messages.set(parser.applyLines(filtered));
    if (storedContextWindow) lastContextUsage.update(v => v ? { ...v, total: storedContextWindow } : v);
    const id = get(currentSessionId);
    if (id && id !== '__new__') updateSessionFiles(id, filtered);
  }

  async function wsSend(msg) {
    if (ws?.readyState !== 1) return;
    wtrace('client', 'server', msg.type, msg.sessionId, { e2e: !!encKey });
    if (encKey) {
      try {
        const { type, ...rest } = msg;
        const { nonce, ciphertext } = await encrypt(encKey, JSON.stringify(rest));
        ws.send(JSON.stringify({ type, nonce, ciphertext }));
        return;
      } catch (e) {
        console.error('[e2e] encrypt failed:', e);
        return;
      }
    }
    ws.send(JSON.stringify(msg));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`);
    ws = sock;
    sock.onopen  = () => {
      if (!destroyed && ws === sock) {
        wsOk.set(true);
        wsSend({ type: 'list_sessions' });
      }
    };
    sock.onclose = (e) => {
      wsOk.set(false);
      if (destroyed || ws !== sock) return;
      // 1008 = token rejected (expired or revoked): silently refresh, then
      // reconnect with the new token. Credential failure triggers onAuthFailure
      // (login screen) via auth-refresh config; transient refresh failure falls
      // back to the 3 s retry loop like any other close (e.g. 4503 host down).
      if (e.code === 1008) {
        refreshToken().then(() => connect()).catch((err) => {
          if (!err.credential && !destroyed && ws === sock) setTimeout(connect, 3000);
        });
      } else setTimeout(connect, 3000);
    };
    ws.onerror = () => {};
    ws.onmessage = async ({ data }) => {
      if (destroyed) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }

      // Decrypt per-field encrypted messages (type stays plaintext, rest in ciphertext).
      if (msg.nonce && msg.ciphertext && encKey) {
        try {
          const inner = JSON.parse(await decrypt(encKey, msg.nonce, msg.ciphertext));
          msg = { type: msg.type, ...inner };
          wtrace('server', 'client', msg.type, msg.sessionId, { e2e: 'decrypted' });
        } catch (e) {
          console.error('[e2e] decrypt failed, key mismatch — forcing re-login:', e);
          onLogout();
          return;
        }
      } else if (msg.nonce && msg.ciphertext && !encKey) {
        // Encrypted message but no key — need to re-login
        console.warn('[e2e] encrypted message received but no key, forcing re-login');
        onLogout();
        return;
      } else if (encKey && msg.type !== 'host_status') {
        // Reject plaintext when keys exist (downgrade protection)
        console.warn('[e2e] dropping plaintext message while keys exist:', msg.type);
        return;
      } else {
        wtrace('server', 'client', msg.type, msg.sessionId);
      }

      if (msg.type === 'agent_ctl_result') {
        if (msg.event === 'set_model') {
          sysMsg(msg.ok ? `model → ${msg.model}` : `model switch failed: ${msg.error ?? 'unknown error'}`);
        }
        return;
      }

      if (msg.type === 'session_list') {
        agents = msg.agents ?? legacyAgents;
        const incoming = dedupById(msg.sessions ?? []);
        sessions.update(list => {
          const filesMap = new Map(list.map(s => [s.id, s.files]));
          return incoming.map(s => filesMap.has(s.id) ? { ...s, files: filesMap.get(s.id) } : s);
        });
        if (msg.hostCwd) hostCwd = msg.hostCwd;
        if (Array.isArray(msg.models) && msg.models.length) modelRegistry.set(msg.models);
        // Sessions arrive via WS only — do initial navigation if not yet done
        if (incoming.length > 0 && !get(currentSessionId)) {
          const { sessionId: hashId, file: hashFile } = parseHash();
          const target = (hashId && hashId !== 'new' && incoming.find(s => s.id === hashId))
            ? hashId
            : incoming[0].id;
          console.debug('[history] WS session_list: initial navigation to', target);
          history.replaceState(null, '', makeHash(target, hashFile));
          currentSessionId.set(target);
          if (hashFile) fileViewPath = hashFile;
          loadSessionHistory(target);
        }
      }
      else if (msg.type === 'claude_line') {
        const { sessionId, line } = msg;
        wtrace('server', 'client', 'claude_line', sessionId, { current: get(currentSessionId)?.slice(0,8), lines: currentLines.length });
        if (sessionId === get(currentSessionId)) {
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'ai-title') { if (ev.aiTitle) sessionTitle = ev.aiTitle; return; }
            if (ev.type === 'user' && typeof ev.message?.content === 'string') {
              clearTimeout(pendingEchoTimer);
              sendPending = false;
              pendingClearFn?.();
              pendingClearFn = null;
            }
          } catch {}
          currentLines.push(line);
          lineCount++;
          rawLinesLoaded++;
          parser.parseLine(line, true);
          // Drain any permission_requests that arrived before their tool_use claude_line
          if (pendingPerms.size) {
            const before = pendingPerms.size;
            messages.update(ms => ms.map(m => {
              const pf = m.toolId && pendingPerms.get(m.toolId);
              if (pf) { pendingPerms.delete(m.toolId); return { ...m, ...pf }; }
              return m;
            }));
          }
          try { const ev = JSON.parse(line); if (ev.type === 'assistant') updateSessionFiles(sessionId, currentLines); } catch {}
        } else {
          if (!sessionData.has(sessionId)) sessionData.set(sessionId, []);
          sessionData.get(sessionId).push(line);
        }
      }
      else if (msg.type === 'agent_event') {
        const toState = ev => ev === 'idle' ? 'idle' : (ev === 'started' || ev === 'streaming') ? 'running' : null;
        wtrace('server', 'client', 'agent_evt', msg.sessionId, { batch: !!msg.states, event: msg.event, awaiting: awaitingNewSession });
        if (msg.states) {
          sessions.update(list => list.map(s =>
            msg.states[s.id] !== undefined ? { ...s, agentState: toState(msg.states[s.id]) } : s
          ));
        } else {
          const { sessionId, event } = msg;
          sessions.update(list => list.map(s =>
            s.id === sessionId ? { ...s, agentState: toState(event) } : s
          ));
          if (event === 'idle' && sessionId === get(currentSessionId) && get(vibrateOnDone)) {
            navigator.vibrate?.(40);
          }
          if (awaitingNewSession && event === 'started' && sessionId !== get(currentSessionId)) {
            wtrace('client', 'self', 'awaiting_switch', sessionId);
            awaitingNewSession = false;
            switchSession(sessionId);
          }
        }
      }
      else if (msg.type === 'permission_request') {
        const { sessionId: sid, toolUseId, toolName, input, title, displayName, description } = msg;
        if (sid !== get(currentSessionId)) return;
        const permFields = { toolUseId, toolName, displayName, title, description, resolved: false };
        const cur = get(messages);
        const match = cur.find(m => m.toolId === toolUseId);
        if (match) {
          messages.update(ms => ms.map(m =>
            m.toolId === toolUseId ? { ...m, ...permFields } : m
          ));
        } else {
          pendingPerms.set(toolUseId, permFields);
        }
      }
      else if (msg.type === 'host_status') {
        hostStatus.set(msg.connected ? 'connected' : 'disconnected');
        if (!msg.connected) { parser.finalizeIncomplete(); }
      }
    };
  }

  function respondPermission(toolUseId, allow, opts = {}) {
    wsSend({ type: 'permission_response', toolUseId, allow, ...opts });
    messages.update(ms => ms.map(m =>
      m.toolUseId === toolUseId
        ? { ...m, resolved: true, decision: allow ? 'allowed' : 'denied' }
        : m
    ));
  }

  async function switchSession(id) {
    if (id === get(currentSessionId)) return;
    history.pushState(null, '', makeHash(id));

    fileViewPath = null;
    diffViewCommit = null; diffViewFile = null;
    saveCurrentCache();

    if (get(currentSessionId)) { console.debug('[history] switchSession: saving', currentLines.length, 'lines to sessionData for', get(currentSessionId)); sessionData.set(get(currentSessionId), [...currentLines]); }

    currentSessionId.set(id);
    currentLines = [];
    lineCount = 0;
    rawLinesLoaded = 0;
    sessionTitle = '';
    storedContextWindow = null;
    parser.resetTurnState();

    const sd = sessionData.get(id);
    if (sd?.length > 0) {
      // Restore from sessionData — no HTTP fetch needed
      const lsCached = getHistory(id);
      if (lsCached?.title) sessionTitle = lsCached.title;
      if (lsCached?.contextWindow) storedContextWindow = lsCached.contextWindow;
      currentLines = [...sd];
      lineCount = lsCached
        ? lsCached.lineCount + (sd.length - lsCached.lines.length)
        : sd.length;
      rawLinesLoaded = lineCount; // sessionData has everything we've seen
      console.debug('[history] switchSession: restoring from sessionData', sd.length, 'lines, lineCount=', lineCount);
      applyHistoryLines(currentLines);
    } else {
      if (!hasHistory(id)) { wtrace('client', 'self', 'clear_messages', id); messages.set([]); }
      await loadSessionHistory(id);
    }
  }

  function sysMsg(text) {
    messages.update(ms => [...ms, { id: 'sys-' + ++sysCounter, role: 'system', text }]);
  }

  function runCodetteCommand(name) {
    switch (name) {
      case 'codette-status': {
        const h = get(hostStatus);
        const w = get(wsOk);
        sysMsg(`host: ${h}  ·  websocket: ${w ? 'connected' : 'disconnected'}`);
        return;
      }
      case 'codette-inline-files': {
        const sid = get(currentSessionId);
        const cwd = get(sessions).find(s => s.id === sid)?.cwd ?? null;
        wsSend({ type: 'user', sessionId: sid, message: { role: 'user', content: makeInlineFilePrompt(cwd) } });
        sysMsg('inline file viewer enabled');
        return;
      }
      case 'codette-html-render': {
        const sid = get(currentSessionId);
        wsSend({ type: 'user', sessionId: sid, message: { role: 'user', content: HTML_RENDER_PROMPT } });
        sysMsg('html render enabled');
        return;
      }
    }
  }

  async function handleSend(text, clearFn) {
    const decision = decide(text, { registry: get(slashRegistry) });
    if (decision.kind === 'codette') { runCodetteCommand(decision.name); clearFn?.(); return; }
    if (decision.kind === 'hint') { sysMsg(decision.text); clearFn?.(); return; }
    if (decision.kind === 'agent_ctl') {
      const sid = get(currentSessionId);
      if (!sid || sid === '__new__') {
        // Before the session exists, a model choice is deferred and applied
        // at session start via codette_settings; other controls need an agent.
        if (decision.event === 'set_model') {
          pendingModel = decision.model;
          sysMsg(`model ${decision.model} queued for the new session`);
        } else {
          sysMsg('no active session');
        }
        clearFn?.(); return;
      }
      const { kind: _k, ...ctl } = decision;
      wsSend({ type: 'agent_ctl', sessionId: sid, ...ctl });
      // No local ack — confirmation arrives as agent_ctl_result from the host.
      clearFn?.(); return;
    }
    // 'passthrough' and 'message': ordinary user message

    const sid = get(currentSessionId);
    if (!sid || sid === '__new__') {
      if (!agents.some(a => a.id === activeAgentId)) {
        sysMsg('Selected agent unavailable. Choose an available agent in New session.');
        return;
      }
      awaitingNewSession = true;
      clearFn?.();
      const settings = { ...pendingSettings, agentId: activeAgentId, ...(pendingModel && { model: pendingModel }) };
      pendingModel = null;
      wsSend({ type: 'user', sessionId: '__new__', message: { role: 'user', content: text }, cwd: pendingCwd ?? hostCwd, codette_settings: settings });
      return;
    }

    if (ws?.readyState !== 1) return;
    sendPending = true;
    pendingClearFn = clearFn ?? null;
    clearTimeout(pendingEchoTimer);
    pendingEchoTimer = setTimeout(() => {
      sendPending = false;
      pendingClearFn = null;
    }, 8000);
    wsSend({ type: 'user', sessionId: get(currentSessionId), message: { role: 'user', content: text } });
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
    pendingModel = null;
    fileViewPath = null;
    diffViewCommit = null; diffViewFile = null;
    saveCurrentCache();
    sessionTitle = '';
    history.pushState(null, '', makeHash('new'));
    currentSessionId.set('__new__');
    currentLines = [];
    rawLinesLoaded = 0;
    messages.set([]);
    parser.resetTurnState();
    if (window.innerWidth <= 640) sidebarOpen = false;
  }

  async function handleDelete(id) {
    try {
      await deleteSession(id, token);
    } catch (e) { console.error('handleDelete fetch:', e); }
  }

  function handleAgentCtl({ id, event }) {
    wsSend({ type: 'agent_ctl', sessionId: id, event });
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
    <span class="session-title">{sessionTitle}</span>
    <div class="indicators">
      <span class="dot" class:on={$hostStatus === 'connected'}>host</span>
      <span class="dot" class:on={$wsOk}>ws</span>
      <span class="dot ai" class:on={currentAgentActive} class:idle={currentAgentState === 'idle'}>{activeAgentName}</span>
      {#if $lastCost != null}
        <span class="cost">${$lastCost.toFixed(4)}</span>
      {/if}
    </div>
    <div class="user-menu-wrap">
      <button class="user-btn" onclick={() => userMenuOpen = !userMenuOpen}>{username} <span class="gear">⚙</span></button>
      {#if userMenuOpen}
        <div class="user-menu">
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
      {agents}
      sessions={$sessions}
      currentId={$currentSessionId}
      open={sidebarOpen}
      {hostCwd}
      sessionId={$currentSessionId}
      {token}
      showFileChips={$showFileChips}
      onSelect={handleSelect}
      onDelete={handleDelete}
      onNewSession={handleNewSession}
      onAgentCtl={handleAgentCtl}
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
          sessionId={$currentSessionId}
          commit={diffViewCommit}
          file={diffViewFile}
          {token}
          onClose={() => { diffViewCommit = null; diffViewFile = null; }}
        />
      {:else if fileViewPath}
        <FileView
          sessionId={$currentSessionId}
          path={fileViewPath}
          {token}
          onClose={() => { fileViewPath = null; history.pushState(null, '', makeHash(get(currentSessionId))); }}
        />
      {/if}
      <div class="chat-main" class:hidden={fileViewPath || diffViewCommit || diffViewFile}>
        <MessageList hostStatus={$hostStatus} {historyLoading} sessionId={$currentSessionId} {token} onOpenFile={path => handleFileOpen({ path })} hasMoreHistory={lineCount - rawLinesLoaded > 0} onLoadEarlier={loadEarlierHistory} onRespond={respondPermission} />
      </div>
      <div class="ctx-shell" class:ctx-open={ctxBarOpen}
        style={$lastContextUsage ? `--ctx-pct:${Math.min(100, $lastContextUsage.used / $lastContextUsage.total * 100).toFixed(1)}%` : '--ctx-pct:0%'}>
        <div class="ctx-above">
          <div class="ctx-above-inner">
            {#if $lastContextUsage}
              {#if $lastContextUsage.model}<em>{$lastContextUsage.model}</em> <span class="ctx-sep">·</span>{/if}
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
          disabled={inputDisabled || sendPending}
          placeholder={inputPlaceholder}
          sendLabel={sendPending ? '…' : currentAgentActive ? 'send' : 'send & start'}
          onSend={handleSend}
        />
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
    background: none; border: none; padding: 0; cursor: pointer; font: inherit;
    color: var(--accent); font-weight: 600; font-size: .88rem;
  }
  .brand:hover, .brand[aria-pressed="true"] { color: var(--accent-light); text-decoration: underline; text-underline-offset: 3px; }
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
  .ctx-sep { color: var(--border); margin: 0 2px; }
  .ctx-dim { font-style: italic; }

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
