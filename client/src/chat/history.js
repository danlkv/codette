// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

import { writable, get } from 'svelte/store';
import { messages, lastContextUsage, sessions, currentSessionId } from '../store.js';
import { fetchHistory } from '../utils/api.js';
import { getHistory, saveHistory } from '../utils/storage.js';
import { extractFilesFromLines } from './files.js';

const LOAD_LIMIT = 200;

function titleOf(line) {
  try { const ev = JSON.parse(line); return ev.type === 'ai-title' ? ev.aiTitle ?? '' : null; } catch { return null; }
}
const isTitle = (line) => titleOf(line) !== null;
const BATCH_SIZE = 400;

// Saved conversation history read over HTTP as Claude JSONL lines, with a
// localStorage cache. Both the relay and the local backend use it.
// getToken returns the current token: the relay refreshes it while the page is open.
export function createHistory({ getToken, parser }) {
  const title = writable('');
  const loading = writable(true);
  const hasMore = writable(false);
  let currentLines = [];  // raw jsonl lines for current session (for cache writes)
  let lineCount = 0;      // server totalLines at last fetch + live lines since
  let rawLinesLoaded = 0; // raw lines loaded including filtered (ai-title etc.) — used for earlier-history offset
  let loadingEarlier = false;
  let contextWindow = null;
  let revision = 0;       // discards responses for a session no longer shown

  const counts = () => hasMore.set(lineCount - rawLinesLoaded > 0);
  const setTitle = (line) => { const t = titleOf(line); if (t) title.set(t); };

  function updateSessionFiles(id, lines) {
    const cwd = get(sessions).find(s => s.id === id)?.cwd ?? null;
    const files = extractFilesFromLines(lines, cwd);
    sessions.update(list => list.map(s => s.id === id ? { ...s, files } : s));
  }

  function apply(lines) {
    const filtered = [];
    for (const line of lines) {
      try { const ev = JSON.parse(line); if (ev.type === 'ai-title') { if (ev.aiTitle) title.set(ev.aiTitle); continue; } } catch {}
      filtered.push(line);
    }
    currentLines = filtered;
    messages.set(parser.applyLines(filtered));
    if (contextWindow) lastContextUsage.update(v => v ? { ...v, total: contextWindow } : v);
    const id = get(currentSessionId);
    if (id && id !== '__new__') updateSessionFiles(id, filtered);
  }

  function save() {
    const id = get(currentSessionId);
    if (!id || id === '__new__' || currentLines.length === 0) return;
    const r = saveHistory(id, { lines: currentLines, lineCount, title: get(title), contextWindow });
    console.debug('[history] save:', id, r.lines, 'lines,', (r.bytes/1024).toFixed(1), 'KB', r.summarized ? '(summarized)' : '', r.evicted ? `evicted:${r.evicted}` : '', r.stored ? 'ok' : 'FAILED');
  }

  // Always fetches the latest page and replaces the view. The cached copy is
  // only shown while the fetch runs: the file can change in ways appending
  // new lines would miss (a rewind starts a new branch).
  async function fetchAndApply(id, request) {
    try {
      const data = await fetchHistory(id, { limit: LOAD_LIMIT }, getToken());
      if (request !== revision) return;
      const lines = data.lines ?? [];
      // A new session's file can hold only its title while the first turn
      // streams. Live lines arrived during the fetch: keep them.
      const titles = lines.filter(isTitle);
      if (titles.length === lines.length && currentLines.length > 0) {
        for (const line of titles) setTitle(line);
        lineCount = data.totalLines + currentLines.length;
        rawLinesLoaded = lineCount;
      } else {
        lineCount = data.totalLines;
        rawLinesLoaded = lines.length;
        apply(lines);
      }
      saveHistory(id, { lines: currentLines, lineCount, title: get(title), contextWindow });
    } catch (e) { console.error('fetchAndApplyHistory:', e); }
    finally { if (request === revision) counts(); }
  }

  return {
    title,
    loading,
    hasMore,
    get lines() { return currentLines; },
    get lineCount() { return lineCount; },
    apply,
    save,

    // Clears the view for another session without touching the cache.
    reset() {
      revision++;
      currentLines = [];
      lineCount = 0;
      rawLinesLoaded = 0;
      contextWindow = null;
      title.set('');
      parser.resetTurnState();
      counts();
    },

    setContextWindow(cw) { contextWindow = cw; },

    // Shows the cached copy at once, then the latest page from the host.
    async load(id) {
      if (!id || id === '__new__') return;
      const request = ++revision;
      const cached = getHistory(id);
      if (cached) {
        if (cached.title) title.set(cached.title);
        if (cached.contextWindow) contextWindow = cached.contextWindow;
        apply(cached.lines);
      } else {
        messages.set([]);
      }
      await fetchAndApply(id, request);
    },

    // Restores lines kept in memory for a background session.
    restore(id, lines) {
      const cached = getHistory(id);
      if (cached?.title) title.set(cached.title);
      if (cached?.contextWindow) contextWindow = cached.contextWindow;
      lineCount = cached ? cached.lineCount + (lines.length - cached.lines.length) : lines.length;
      rawLinesLoaded = lineCount; // memory has everything we've seen
      apply([...lines]);
      counts();
    },

    // Records one live line for the displayed session. Returns false for an
    // ai-title line, which only renames the session.
    push(line) {
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'ai-title') { if (ev.aiTitle) title.set(ev.aiTitle); return false; }
      } catch {}
      currentLines.push(line);
      lineCount++;
      rawLinesLoaded++;
      return true;
    },

    filesChanged(id) { updateSessionFiles(id, currentLines); },

    async loadEarlier() {
      const id = get(currentSessionId);
      if (!id || id === '__new__' || loadingEarlier) return;
      const startLine = lineCount - rawLinesLoaded;
      if (startLine <= 0) return;
      loadingEarlier = true;
      const request = revision;
      try {
        const offset = Math.max(0, startLine - BATCH_SIZE);
        const limit = startLine - offset;
        const data = await fetchHistory(id, { offset, limit }, getToken());
        const batch = data.lines ?? [];
        if (request !== revision || batch.length === 0) return;
        rawLinesLoaded += batch.length;
        apply([...batch, ...currentLines]);
        // lineCount unchanged — prepend doesn't change server file size
      } catch (e) { console.error('loadEarlierHistory:', e); }
      finally { loadingEarlier = false; counts(); }
    },
  };
}
