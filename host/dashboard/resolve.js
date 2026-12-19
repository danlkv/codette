// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Path resolution ──────────────────────────────────────────────────────────
// String rules only; never touches the filesystem.

// Join `rel` onto a symbolic directory (`/abs`, `~`, `~/x`) and normalize `.`/`..`.
// An absolute or `~`-rooted `rel` replaces `dir`. Returns null when `..` climbs above `~`.
export function joinPath(dir, rel) {
  const full = /^(\/|~(\/|$))/.test(rel) ? rel : `${dir}/${rel}`;
  const tilde = full === '~' || full.startsWith('~/');
  const out = [];
  for (const seg of full.split('/').slice(tilde ? 1 : 0)) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') out.push(seg);
    else if (out.length) out.pop();
    else if (tilde) return null;
  }
  return tilde ? ['~', ...out].join('/') : '/' + out.join('/');
}

export function resolvePath(expression, dir, home) {
  if (!expression || /[*?[$`]/.test(expression)) return null;
  const expandHome = p => (p === '~' || p.startsWith('~/')) ? home + p.slice(1) : p;
  const expr = expandHome(expression);
  if (expr.startsWith('/')) return joinPath('/', expr);
  if (dir == null || expr.startsWith('~')) return null;  // `~user` needs the filesystem
  const base = expandHome(dir);
  return base.startsWith('/') ? joinPath(base, expr) : null;
}
