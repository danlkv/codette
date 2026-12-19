// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// ── Pushes filter ────────────────────────────────────────────────────────────
// `git push` and `glab mr create --fill|--push` in shell commands; git's status
// rows in the tool result confirm the outcome when the push is the call's only
// command besides leading `cd`s. Rules: dashboard.spec.md,
// "Push findings". Git config is never read, so implicit remotes stay null.

import { parseShell } from '../shell.js';
import { joinPath } from '../resolve.js';

const GIT_FLAGS = new Set(['--no-pager', '-P', '-p', '--paginate', '--bare', '--no-replace-objects']);
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const PUSH_FLAGS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress',
  '--verify', '--no-verify', '--atomic', '--no-atomic', '--porcelain', '--thin', '--no-thin', '--prune', '-4', '-6',
  '--ipv4', '--ipv6', '--follow-tags', '--no-follow-tags', '--tags', '--all', '--branches', '--mirror',
  '--force-if-includes', '--no-force-if-includes', '--no-signed']);
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--recurse-submodules', '--signed']);

const clean = v => (v && !/[*?[$`]/.test(v) ? v : null);

// A ref as written → { branch, tag } (HEAD and patterns are unknown).
function refName(ref) {
  if (ref.startsWith('refs/tags/')) return { branch: null, tag: clean(ref.slice(10)) };
  const name = ref.startsWith('refs/heads/') ? ref.slice(11) : ref;
  return { branch: name === 'HEAD' || name.startsWith('refs/') ? null : clean(name), tag: null };
}

// Push findings of one `git ... push ...` command, or [] when it is not one.
function gitPush(argv, dir) {
  let k = 1;
  for (; k < argv.length && argv[k].startsWith('-'); k++) {
    const [opt, value] = argv[k].split(/=(.*)/s);
    if (GIT_FLAGS.has(argv[k])) continue;
    if (!GIT_VALUE_OPTS.has(opt)) return [];
    const v = value ?? argv[++k];
    if (opt === '-C') dir = dir != null && v !== undefined && !/[*?[$`]/.test(v) ? joinPath(dir, v) : null;
  }
  if (argv[k] !== 'push') return [];

  let force = false, del = false, dryRun = false, known = true;
  const positional = [];
  for (k++; k < argv.length; k++) {
    const a = argv[k], [opt] = a.split('=');
    if (a === '--') { positional.push(...argv.slice(k + 1)); break; }
    if (!a.startsWith('-') || a === '-') positional.push(a);
    else if (a === '-f' || a === '--force' || opt === '--force-with-lease') force = true;
    else if (a === '-d' || a === '--delete') del = true;
    else if (a === '-n' || a === '--dry-run') dryRun = true;
    else if (PUSH_VALUE_OPTS.has(opt)) { if (!a.includes('=') && opt !== '--signed' && opt !== '--recurse-submodules') k++; }
    else if (!PUSH_FLAGS.has(a)) known = false;  // its value might look like a remote
  }

  const base = { remote: null, branch: null, tag: null, force, delete: del,
    status: dryRun ? 'dry_run' : 'attempted', evidence: 'inferred', commit: null, dir };
  if (!known) return [base];
  const [remote = null, ...specs] = positional;
  base.remote = clean(remote);
  const found = [];
  for (let i = 0; i < specs.length; i++) {
    if (specs[i] === 'tag' && i + 1 < specs.length) { found.push({ ...base, tag: clean(specs[++i]) }); continue; }
    let spec = specs[i], forced = force;
    if (spec.startsWith('+')) { spec = spec.slice(1); forced = true; }
    const colon = spec.indexOf(':');
    const dst = colon < 0 ? spec : spec.slice(colon + 1);
    const deleted = del || (colon === 0);
    found.push({ ...base, ...refName(dst), force: forced, delete: deleted });
  }
  return found.length ? found : [base];
}

// `glab mr create` pushes the source branch when given --fill or --push.
function glabPush(argv, dir) {
  if (argv[1] !== 'mr' || argv[2] !== 'create') return [];
  const args = argv.slice(3);
  if (!args.includes('--fill') && !args.includes('--push')) return [];
  let branch = null;
  args.forEach((a, k) => {
    if (a === '--source-branch' || a === '-s') branch = args[k + 1] ?? null;
    else if (a.startsWith('--source-branch=')) branch = a.slice(16);
  });
  return [{ remote: null, branch: clean(branch), tag: null, force: false, delete: false,
    status: 'attempted', evidence: 'inferred', commit: null, dir }];
}

// git's per-ref status rows: ` <flag> <summary> <from> -> <to> [(reason)]`.
const ROW = /^\s*([ +\-*!=])\s+(\[[^\]]+\]|[0-9a-f]+\.\.\.?([0-9a-f]+))\s+(\S+)(?:\s+->\s+(\S+))?/;

function rows(output) {
  const out = [];
  for (const line of output.split('\n')) {
    const m = line.match(ROW);
    if (m) {
      const [, flag, summary, commit, from, to] = m;
      const status = flag === '!' ? 'rejected' : flag === '=' || summary === '[up to date]' ? 'up_to_date' : 'succeeded';
      const { branch, tag } = refName(to ?? from);
      out.push({ name: branch ?? tag, status, commit: commit ?? null });
    } else if (line.trim() === 'Everything up-to-date') out.push({ name: null, status: 'up_to_date', commit: null });
  }
  return out;
}

function analyze(items) {
  const out = [], byCall = new Map();
  for (const it of items) {
    if (it.kind === 'tool_call' && it.op.type === 'shell') {
      const found = [];
      const { commands, skipped } = parseShell(it.op.command, it.cwd);
      for (const { argv, dir } of commands) {
        const pushes = argv[0] === 'git' ? gitPush(argv, dir) : argv[0] === 'glab' ? glabPush(argv, dir) : [];
        found.push(...pushes.map(p => ({ line: it.source.line, timestamp: it.timestamp, ...p })));
      }
      // The output is the push's own only when the push is the last command and all others are `cd`.
      const attributable = !skipped && commands.slice(0, -1).every(c => c.argv[0] === 'cd');
      if (found.length && attributable) byCall.set(it.callId, found);
      out.push(...found);
    } else if (it.kind === 'tool_result' && byCall.has(it.callId)) {
      const found = byCall.get(it.callId);
      for (const row of rows(it.output)) {
        // A row names one ref; `Everything up-to-date` names none and fits only a lone push.
        const matches = row.name === null ? found : found.filter(p => (p.branch ?? p.tag) === row.name);
        const fit = matches.length === 1 ? matches
          : row.name !== null && !matches.length ? found.filter(p => p.branch === null && p.tag === null) : [];
        if (fit.length !== 1 || fit[0].status === 'dry_run') continue;
        Object.assign(fit[0], { status: row.status, evidence: 'reported', commit: row.commit });
      }
    }
  }
  return out;
}

export default { name: 'pushes', analyze };
