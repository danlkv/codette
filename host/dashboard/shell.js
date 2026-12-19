// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Shell parser ─────────────────────────────────────────────────────────────
// Splits a shell command string into simple commands and tracks the symbolic
// working directory of each. Never runs anything. Anything it does not
// understand yields no Command for that part (see dashboard.spec.md).
//
//   parseShell(command, dir) → { commands: [{ argv, dir, redirects, heredoc }], skipped }
// `skipped` counts the parts that gave no Command (assignments, unsupported or
// unparsed syntax), so a caller can tell whether `commands` is the whole line.

import { joinPath } from './resolve.js';

// Longest first, so that `&&` wins over `&`.
const OPS = ['&>>', '<<-', '<<<', '((', '&&', '||', '|&', ';;', '>>', '>|', '<<', '<>', '>&', '<&', '&>',
  ';', '&', '|', '(', ')', '<', '>'];
const REDIRS = new Set(['>', '>>', '>|', '<', '<<', '<<-', '<<<', '<>', '>&', '<&', '&>', '&>>']);
const REDIR_OP = { '>': '>', '>|': '>', '&>': '>', '>>': '>>', '&>>': '>>', '<': '<' };
const META = ' \t\n;&|()<>';
const PREFIX_KEYWORDS = new Set(['then', 'else', 'elif', 'do', '{', '}', '!', 'time']);
const DIR_CHANGERS = new Set(['cd', 'pushd', 'popd', 'source', '.', 'eval']);
const UNKNOWN = { cur: null, prev: null };

class Unsupported extends Error {}

// Index just past the `)` or `}` that closes a construct opened before `i`.
function skipBalanced(s, i, open, close) {
  for (let depth = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') i++;
    else if (c === "'" || c === '"' || c === '`') i = skipTo(s, i + 1, c) - 1;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i + 1;
  }
  throw new Unsupported('unterminated');
}

// Index just past the next unescaped `close` (no escapes inside single quotes).
function skipTo(s, i, close) {
  for (; i < s.length; i++) {
    if (s[i] === '\\' && close !== "'") i++;
    else if (s[i] === close) return i + 1;
  }
  throw new Unsupported('unterminated');
}

// Token: { t: 'word', v, quoted, bad } | { t: 'op', v } | { t: 'redir', v, body? } | { t: 'eof' }
// `bad` marks words holding command substitution or other unsupported syntax.
function tokenize(s) {
  const toks = [];
  let pending = [], wantDelim = null, i = 0;

  const readHeredocs = () => {
    for (const { tok, delim, strip } of pending) {
      let body = '';
      while (i < s.length) {
        let j = s.indexOf('\n', i);
        if (j < 0) j = s.length;
        const line = strip ? s.slice(i, j).replace(/^\t+/, '') : s.slice(i, j);
        i = j + 1;
        if (line === delim) break;
        body += line + '\n';
      }
      tok.body = body;
    }
    pending = [];
  };

  try { readTokens(); } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    toks.push({ t: 'word', v: '', quoted: false, bad: true });  // drops the command it ends
    i = s.length;
  }
  readHeredocs();
  toks.push({ t: 'eof' });
  return toks;

  function readTokens() {
    while (i < s.length) {
      const c = s[i];
      if (c === ' ' || c === '\t') { i++; continue; }
      if (c === '\\' && s[i + 1] === '\n') { i += 2; continue; }
      if (c === '\n') { toks.push({ t: 'op', v: '\n' }); i++; readHeredocs(); continue; }
      if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
      if ((c === '<' || c === '>') && s[i + 1] === '(') {  // process substitution
        i = skipBalanced(s, i + 2, '(', ')');
        toks.push({ t: 'word', v: '', quoted: false, bad: true });
        continue;
      }
      const op = OPS.find(o => s.startsWith(o, i));
      if (op === '((') {  // arithmetic command: skipped whole
        i = skipBalanced(s, i + 2, '(', ')');
        if (s[i] !== ')') throw new Unsupported('arithmetic');
        i++;
        toks.push({ t: 'op', v: op });
        continue;
      }
      if (op) {
        i += op.length;
        const tok = REDIRS.has(op) ? { t: 'redir', v: op } : { t: 'op', v: op };
        toks.push(tok);
        if (op === '<<' || op === '<<-') wantDelim = tok;
        continue;
      }

      let v = '', quoted = false, bad = false, plain = true;
      while (i < s.length && !META.includes(s[i])) {
        const ch = s[i];
        if (ch === '\\') {
          if (s[i + 1] !== '\n') v += s[i + 1] ?? '';
          i += 2; quoted = true; plain = false;
        } else if (ch === "'") {
          const end = s.indexOf("'", i + 1);
          if (end < 0) throw new Unsupported('unterminated quote');
          v += s.slice(i + 1, end); i = end + 1; quoted = true; plain = false;
        } else if (ch === '"') {
          quoted = true; plain = false; i++;
          while (s[i] !== '"') {
            if (i >= s.length) throw new Unsupported('unterminated quote');
            if (s[i] === '\\' && '$`"\\\n'.includes(s[i + 1])) { if (s[i + 1] !== '\n') v += s[i + 1]; i += 2; }
            else if (s.startsWith('$(', i)) { bad = true; i = skipBalanced(s, i + 2, '(', ')'); }
            else if (s[i] === '`') { bad = true; i = skipTo(s, i + 1, '`'); }
            else v += s[i++];
          }
          i++;
        } else if (s.startsWith('$(', i)) { bad = true; plain = false; i = skipBalanced(s, i + 2, '(', ')'); }
        else if (ch === '`') { bad = true; plain = false; i = skipTo(s, i + 1, '`'); }
        else if (s.startsWith("$'", i)) { bad = true; plain = false; i = skipTo(s, i + 2, "'"); }
        else if (s.startsWith('${', i)) { const end = skipBalanced(s, i + 2, '{', '}'); v += s.slice(i, end); i = end; plain = false; }
        else { v += ch; i++; if (!/\d/.test(ch)) plain = false; }
      }
      // `2>file`: a bare number right before a redirection is its fd, not a word.
      if (plain && (s[i] === '<' || s[i] === '>')) continue;
      const word = { t: 'word', v, quoted, bad };
      toks.push(word);
      if (wantDelim) { pending.push({ tok: wantDelim, delim: v, strip: wantDelim.v === '<<-' }); wantDelim = null; }
    }
  }
}

// Directory state. Once `cur` is unknown, `cd -` cannot recover it either.
const state = (cur, prev) => (cur == null ? UNKNOWN : { cur, prev });
const merge = (a, b) => state(a.cur === b.cur ? a.cur : null, a.prev === b.prev ? a.prev : null);

function cd(st, args) {
  let k = 0;
  while (/^-[LPe@]+$/.test(args[k] ?? '')) k++;
  if (args[k] === '--') k++;
  const t = args[k];
  if (t === undefined) return state('~', st.cur);
  if (t === '-') return state(st.prev, st.cur);
  if (/[*?[$`]/.test(t) || /^~[^/]/.test(t)) return UNKNOWN;
  const absolute = /^(\/|~(\/|$))/.test(t);
  return state(absolute || st.cur != null ? joinPath(st.cur, t) : null, st.cur);
}

export function parseShell(text, dir) {
  const commands = [];
  let skipped = 0;
  const toks = tokenize(String(text ?? ''));
  let pos = 0, depth = 0;
  const end = toks.length - 1;
  const peek = () => toks[pos];
  const isOp = v => toks[pos].t === 'op' && toks[pos].v === v;
  const isWord = v => toks[pos].t === 'word' && !toks[pos].quoted && toks[pos].v === v;
  const skipNl = () => { while (isOp('\n')) pos++; };
  const abort = () => { if (pos < end) skipped++; pos = end; };

  function list(st, close) {
    for (;;) {
      while (isOp(';') || isOp('\n')) pos++;
      if (pos === end || (close && isOp(close))) return st;
      const after = andOr(st);
      if (isOp('&')) { pos++; continue; }  // background list: its directory changes do not leak
      st = after;
      if (!(pos === end || isOp(';') || isOp('\n') || (close && isOp(close)))) abort();
    }
  }

  // Commands are assumed to succeed unless the operator says otherwise.
  function andOr(st) {
    let ok = pipeline(st), fail = st;
    while (isOp('&&') || isOp('||')) {
      const and = peek().v === '&&';
      pos++; skipNl();
      if (and) { fail = merge(fail, ok); ok = pipeline(ok); }
      else pipeline(fail);
    }
    return ok;
  }

  function pipeline(st) {
    let res = command(st), stages = 1;
    while (isOp('|') || isOp('|&')) { pos++; skipNl(); command(st); stages++; }
    return stages > 1 ? st : res;
  }

  function command(st) {
    if (isOp('((')) { pos++; skipped++; return st; }
    if (!isOp('(')) return simple(st);
    pos++;
    list(st, ')');
    if (!isOp(')')) { abort(); return st; }
    pos++;
    while (peek().t === 'redir' && toks[pos + 1].t === 'word') pos += 2;
    return st;
  }

  function simple(st) {
    for (;;) {
      if (isWord('if') || isWord('while') || isWord('until')) { depth++; pos++; }
      else if (peek().t === 'word' && !peek().quoted && PREFIX_KEYWORDS.has(peek().v)) pos++;
      else if (isWord('fi') || isWord('done')) {
        pos++;
        if (depth > 0 && --depth === 0) st = UNKNOWN;  // the body may have changed it
      } else break;
    }
    if (isWord('for') || isWord('select')) {  // loop header is not a command
      depth++;
      while (peek().t === 'word') pos++;
      skipped++;
      return st;
    }
    if (isWord('[[')) {
      skipped++;
      while (pos < end && !isWord(']]')) pos++;
      if (pos < end) pos++;
      return st;
    }
    if (isWord('case')) {
      skipped++;
      while (pos < end && !isWord('esac')) pos++;
      if (pos < end) pos++;
      return UNKNOWN;
    }
    if (isWord('function')) { abort(); return st; }

    const words = [], redirects = [];
    let heredoc = null, bad = false;
    for (;;) {
      const tk = peek();
      if (tk.t === 'word') { words.push(tk); pos++; continue; }
      if (tk.t !== 'redir') break;
      const target = toks[pos + 1];
      if (target.t !== 'word') { abort(); return st; }
      pos += 2;
      if (target.bad) bad = true;
      if (tk.v === '<<' || tk.v === '<<-') heredoc = tk.body ?? '';
      else if (tk.v === '>&') { if (!/^(\d+-?|-)$/.test(target.v)) redirects.push({ op: '>', target: target.v }); }
      else if (REDIR_OP[tk.v]) redirects.push({ op: REDIR_OP[tk.v], target: target.v });
    }
    if (isOp('(')) { abort(); return st; }  // `name() { ... }`: shell function

    let k = 0;
    while (k < words.length && !words[k].quoted && /^[A-Za-z_]\w*=/.test(words[k].v)) k++;
    const cmdWords = words.slice(k);
    if (!cmdWords.length && !redirects.length && heredoc === null) { if (words.length) skipped++; return st; }
    const argv = cmdWords.map(w => w.v);
    if (bad || cmdWords.some(w => w.bad)) {
      skipped++;
      return !cmdWords.length || cmdWords[0].bad || DIR_CHANGERS.has(argv[0]) ? UNKNOWN : st;
    }
    commands.push({ argv, dir: depth > 0 ? null : st.cur, redirects, heredoc });
    if (argv[0] === 'cd') return cd(st, argv.slice(1));
    if (DIR_CHANGERS.has(argv[0])) return UNKNOWN;
    return st;
  }

  list({ cur: dir ?? null, prev: null }, null);
  return { commands, skipped };
}
