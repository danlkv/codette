// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

function resolvePath(p, cwd) {
  if (typeof p !== 'string' || !p) return null;
  if (p.startsWith('/')) return p;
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

// Saved Claude content and live ACP messages share file chips and sourcefile fences.
const fileTools = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
function recentFiles(blocks, cwd) {
  const files = new Set();
  function add(path) {
    const file = resolvePath(path, cwd);
    if (!file) return;
    files.delete(file);
    files.add(file);
  }
  for (const block of blocks) {
    if (fileTools.has(block?.name)) add(block.input?.file_path ?? block.input?.notebook_path);
    if (typeof block?.text === 'string') {
      for (const match of block.text.matchAll(/```sourcefile\r?\n([^\r\n:]+)/g)) add(match[1].trim());
    }
  }
  return [...files].reverse();
}

export function extractLiveFiles(messages, cwd) {
  return recentFiles(
    messages.filter((m) => m.role === 'tool' || m.role === 'assistant'),
    cwd,
  );
}

export function extractFilesFromLines(lines, cwd = null) {
  // Find last compact_boundary; only scan lines after it
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const ev = JSON.parse(lines[i]);
      if (ev.type === 'system' && ev.subtype === 'compact_boundary') {
        start = i + 1;
        break;
      }
    } catch {}
  }
  const blocks = [];
  for (let i = start; i < lines.length; i++) {
    try {
      const ev = JSON.parse(lines[i]);
      if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue;
      for (const block of ev.message.content) {
        if (block?.type === 'text' || block?.type === 'tool_use') blocks.push(block);
      }
    } catch {}
  }
  return recentFiles(blocks, cwd);
}
