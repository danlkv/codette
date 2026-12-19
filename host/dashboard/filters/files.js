// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Files filter ─────────────────────────────────────────────────────────────
// File operations from file tool calls, harness-reported changed files, and
// shell commands (cat, grep, sed, tee, rm, redirections, Python snippets).
// Rules: dashboard.spec.md, "File findings".

import { parseShell } from '../shell.js';
import { resolvePath } from '../resolve.js';

// GNU-style option parsing. `spec`: `flags` (short, no value), `args` (short,
// value), `optional` (short, value only when attached), `long` ({ name: true |
// false | 'optional' }). Returns null on an unknown option.
function parseOpts(args, spec) {
  const opts = [], operands = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { operands.push(...args.slice(k + 1)); break; }
    if (a.startsWith('--')) {
      const [name, value] = a.slice(2).split(/=(.*)/s);
      const kind = spec.long && Object.hasOwn(spec.long, name) ? spec.long[name] : undefined;
      if (kind === undefined) return null;
      if (kind === true && value === undefined) { if (k + 1 >= args.length) return null; opts.push([name, args[++k]]); }
      else opts.push([name, value ?? null]);
    } else if (a.startsWith('-') && a !== '-') {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if ((spec.flags ?? '').includes(c)) opts.push([c, null]);
        else if ((spec.optional ?? '').includes(c)) { opts.push([c, a.slice(j + 1)]); break; }
        else if ((spec.args ?? '').includes(c)) {
          const value = j + 1 < a.length ? a.slice(j + 1) : args[++k];
          if (value === undefined) return null;
          opts.push([c, value]);
          break;
        } else return null;
      }
    } else operands.push(a);
  }
  return { opts, operands };
}

const has = (opts, ...names) => opts.some(([n]) => names.includes(n));
const values = (opts, ...names) => opts.filter(([n]) => names.includes(n)).map(([, v]) => v);
const files = (operands, operation) => operands.filter(f => f !== '-').map(expression => ({ expression, operation }));

const CAT = { flags: 'AbeEnstTuv', long: Object.fromEntries(['show-all', 'number-nonblank', 'show-ends', 'number',
  'squeeze-blank', 'show-tabs', 'show-nonprinting'].map(n => [n, false])) };
const GREP = { flags: 'EFGPiyvwxclLoqsbHhnTZzaIUrR0123456789', args: 'efmABCDd', long: {
  ...Object.fromEntries(['extended-regexp', 'fixed-strings', 'basic-regexp', 'perl-regexp', 'ignore-case',
    'no-ignore-case', 'invert-match', 'word-regexp', 'line-regexp', 'count', 'files-with-matches',
    'files-without-match', 'only-matching', 'quiet', 'silent', 'no-messages', 'byte-offset', 'with-filename',
    'no-filename', 'line-number', 'initial-tab', 'null', 'null-data', 'text', 'recursive',
    'dereference-recursive', 'line-buffered', 'no-group-separator'].map(n => [n, false])),
  ...Object.fromEntries(['regexp', 'file', 'max-count', 'after-context', 'before-context', 'context', 'label',
    'binary-files', 'devices', 'directories', 'exclude', 'exclude-from', 'exclude-dir', 'include',
    'group-separator'].map(n => [n, true])),
  color: 'optional', colour: 'optional' } };
const SED = { flags: 'nErsuzb', args: 'efl', optional: 'i', long: {
  ...Object.fromEntries(['posix', 'debug', 'sandbox', 'follow-symlinks', 'null-data', 'separate', 'unbuffered',
    'regexp-extended', 'quiet', 'silent', 'binary'].map(n => [n, false])),
  expression: true, file: true, 'line-length': true, 'in-place': 'optional' } };
const TEE = { flags: 'aip', long: { append: false, 'ignore-interrupts': false, 'output-error': 'optional' } };
const RM = { flags: 'fiIdvrR', long: { force: false, interactive: 'optional', 'one-file-system': false,
  'no-preserve-root': false, 'preserve-root': 'optional', recursive: false, dir: false, verbose: false } };

const SCRIPT_RUNNERS = new Set(['node', 'bash', 'sh', 'zsh', 'ruby', 'perl']);

// Index of the `)` closing a call whose `(` is just before `i`, plus its top-level arguments.
function callArgs(code, i) {
  const args = [];
  let depth = 0, start = i;
  for (; i < code.length; i++) {
    const c = code[i];
    if (c === "'" || c === '"') {
      const q = code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      for (i += q.length; i < code.length && !code.startsWith(q, i); i++) if (code[i] === '\\') i++;
      i += q.length - 1;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && depth > 0) depth--;
    else if (depth === 0 && (c === ',' || c === ')')) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
      if (c === ')') return { args: args.filter(Boolean), end: i + 1 };
    }
  }
  return { args: [], end: code.length };
}

// Value of a plain Python string literal, or null (f-strings and expressions are not literals).
function literal(src) {
  const m = src?.match(/^([rRbB]{0,2})('((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")$/s);
  if (!m) return null;
  const body = m[3] ?? m[4];
  return /r/i.test(m[1]) ? body : body.replace(/\\(.)/g, '$1');
}

function modeOps(args) {
  const kw = args.find(a => /^mode\s*=/.test(a));
  const positional = args.filter(a => !/^\w+\s*=/.test(a));
  const src = kw ? kw.replace(/^mode\s*=\s*/, '') : positional[1];
  const mode = src === undefined ? 'r' : literal(src);
  if (mode === null) return ['unknown'];
  if (mode.includes('x')) return ['create'];
  if (mode.includes('w') || mode.includes('a')) return ['write'];
  return mode.includes('+') ? ['read', 'update'] : ['read'];
}

const PATH_METHODS = { write_text: 'write', write_bytes: 'write', read_text: 'read', read_bytes: 'read', unlink: 'delete' };

// File targets of Python source, from string literals only.
function pythonTargets(code) {
  const out = [];
  const target = (at, arg, operation) => {
    const value = literal(arg);
    out.push({ at, ...(value === null ? { expression: arg ?? null, operation, resolvable: false } : { expression: value, operation }) });
  };
  for (const m of code.matchAll(/(?<![\w.])open\s*\(/g)) {
    const { args } = callArgs(code, m.index + m[0].length);
    for (const op of modeOps(args)) target(m.index, args[0], op);
  }
  for (const m of code.matchAll(/(?<![\w.])Path\s*\(/g)) {
    const { args, end } = callArgs(code, m.index + m[0].length);
    const method = code.slice(end).match(/^\s*\.\s*(\w+)\s*\(/);
    if (!method) continue;
    if (Object.hasOwn(PATH_METHODS, method[1])) target(m.index, args[0], PATH_METHODS[method[1]]);
    else if (method[1] === 'open') {
      const modeArgs = callArgs(code, end + method[0].length).args;
      for (const op of modeOps([null, ...modeArgs])) target(m.index, args[0], op);
    }
  }
  for (const m of code.matchAll(/(?<![\w.])os\.(?:remove|unlink)\s*\(/g)) {
    target(m.index, callArgs(code, m.index + m[0].length).args[0], 'delete');
  }
  return out.sort((a, b) => a.at - b.at).map(({ at, ...t }) => t);
}

function pythonCommand(argv, heredoc) {
  const unknown = [{ expression: argv.join(' '), operation: 'unknown', resolvable: false }];
  for (let k = 1; k < argv.length; k++) {
    const a = argv[k];
    if (a === '-c') return k + 1 < argv.length ? pythonTargets(argv[k + 1]) : [];
    if (a === '-m') return unknown;
    if (a === '-W' || a === '-X') k++;
    else if (a === '-') return heredoc === null ? [] : pythonTargets(heredoc);
    else if (!a.startsWith('-')) return unknown;
  }
  return heredoc === null ? [] : pythonTargets(heredoc);
}

// File targets of one parsed shell command: [{ expression, operation, resolvable?, stream? }].
// `stream` marks redirect and tee targets, which are not files when under /dev/.
function commandTargets({ argv, redirects, heredoc }) {
  const [name, ...args] = argv;
  const out = [];
  if (name === 'cat') {
    const p = parseOpts(args, CAT);
    if (p) out.push(...files(p.operands, 'read'));
  } else if (name === 'grep') {
    const p = parseOpts(args, GREP);
    if (p && !has(p.opts, 'r', 'R', 'recursive', 'dereference-recursive')) {
      const explicit = has(p.opts, 'e', 'f', 'regexp', 'file');
      out.push(...files(values(p.opts, 'f', 'file'), 'read'));
      out.push(...files(p.operands.slice(explicit ? 0 : 1), 'read'));
    }
  } else if (name === 'sed') {
    const p = parseOpts(args, SED);
    if (p) {
      const explicit = has(p.opts, 'e', 'f', 'expression', 'file');
      const inPlace = has(p.opts, 'i', 'in-place');
      out.push(...files(values(p.opts, 'f', 'file'), 'read'));
      for (const f of files(p.operands.slice(explicit ? 0 : 1), 'read')) {
        out.push(f);
        if (inPlace) out.push({ ...f, operation: 'update' });
      }
    }
  } else if (name === 'tee') {
    const p = parseOpts(args, TEE);
    if (p) out.push(...files(p.operands, 'write').map(f => ({ ...f, stream: true })));
  } else if (name === 'rm') {
    const p = parseOpts(args, RM);
    if (p && !has(p.opts, 'r', 'R', 'recursive')) out.push(...files(p.operands, 'delete'));
  } else if (/^python[\d.]*$/.test(name ?? '')) {
    out.push(...pythonCommand(argv, heredoc));
  } else if (name === 'ssh' || (SCRIPT_RUNNERS.has(name) && args.length)) {
    out.push({ expression: argv.join(' '), operation: 'unknown', resolvable: false });
  }
  for (const r of redirects) out.push({ expression: r.target, operation: r.op === '<' ? 'read' : 'write', stream: true });
  return out;
}

function analyze(items, { home }) {
  const out = [];
  const add = (it, finding) => out.push({ line: it.source.line, timestamp: it.timestamp, ...finding });
  for (const it of items) {
    if (it.kind === 'tool_call' && it.op.type === 'file') {
      const { path: expression, operation } = it.op;
      add(it, { path: resolvePath(expression, it.cwd, home), expression, dir: it.cwd, operation, evidence: 'declared' });
    } else if (it.kind === 'tool_call' && it.op.type === 'shell') {
      for (const cmd of parseShell(it.op.command, it.cwd).commands) {
        for (const { expression, operation, resolvable = true, stream } of commandTargets(cmd)) {
          const path = resolvable ? resolvePath(expression, cmd.dir, home) : null;
          if (stream && path?.startsWith('/dev/')) continue;
          add(it, { path, expression, dir: cmd.dir, operation, evidence: path ? 'inferred' : 'unresolved' });
        }
      }
    } else if (it.kind === 'tool_result' && it.changedFiles) {
      for (const f of it.changedFiles) add(it, { path: resolvePath(f, it.cwd, home), expression: f, dir: it.cwd, operation: 'write', evidence: 'reported' });
    }
  }
  return out;
}

export default { name: 'files', analyze };
