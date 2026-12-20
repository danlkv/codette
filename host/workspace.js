// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const binaryMime = new Map(
  Object.entries({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    avif: 'image/avif',
    tiff: 'image/tiff',
    tif: 'image/tiff',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
  }),
);
const maxDiff = 256 * 1024;

export function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

// Resolve the session on the host. The caller controls policy, never the request.
export function createWorkspace({ cwdFor, extraRoots = [], unrestricted = false, local = false, root }) {
  function filePath({ sessionId, path }, directory = false) {
    const cwd = cwdFor(sessionId);
    if (local && !cwd) throw new Error('Unknown session');
    if (path === '~' || path?.startsWith('~/')) path = homedir() + path.slice(1);
    if (!path && !(directory && cwd)) throw new Error('Path required');
    const candidate = realpathSync(resolve(cwd || '/', path || '.'));
    if (
      !unrestricted &&
      ![cwd, ...extraRoots].some((root) => root && inside(realpathSync(root), candidate))
    )
      throw new Error('Path outside session cwd');
    return candidate;
  }

  function fs(msg) {
    const path = filePath(msg, true);
    const entries = readdirSync(path, { withFileTypes: true })
      .map((e) => ({ name: e.name, path: join(path, e.name), isDir: e.isDirectory() }))
      .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
    return { entries };
  }

  function file(msg) {
    const path = filePath(msg);
    const mimeType = binaryMime.get(path.split('.').pop().toLowerCase());
    const info = statSync(path);
    const limit = mimeType ? 10 * 1024 * 1024 : 512 * 1024;
    if (!info.isFile() || info.size > limit) throw new Error('Not a regular file or too large');
    const buf = readFileSync(path);
    if (buf.length > limit) throw new Error('File too large');
    const mtime = info.mtimeMs;
    if (mimeType) return { base64: buf.toString('base64'), mimeType, mtime };
    if (buf.includes(0)) throw new Error('Binary file');
    return { content: buf.toString('utf8'), mtime };
  }

  function gitFor(sessionId) {
    const cwd = cwdFor(sessionId);
    if (!cwd) throw new Error('Unknown session');
    const git = (args, maxBuffer) =>
      execFileSync('git', ['--literal-pathspecs', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
        maxBuffer,
      });
    // Git walks up the directory tree. A local token cannot authorize a parent repository.
    if (local && !unrestricted && !inside(root ?? cwd, realpathSync(git(['rev-parse', '--show-toplevel']).trim())))
      throw new Error('Outside workspace repository');
    return git;
  }

  function gitLog({ sessionId }) {
    const git = gitFor(sessionId);
    const out = git(['log', '--format=%H|%aI|%an|%s', '-50']).trim();
    const commits = out
      ? out.split('\n').map((line) => {
          const [hash, date, author, ...subject] = line.split('|');
          return { hash: hash.slice(0, 7), subject: subject.join('|'), date, author };
        })
      : [];
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    return { commits, branch };
  }

  function gitStatus({ sessionId }) {
    const out = gitFor(sessionId)(['status', '--porcelain', '-z', '--no-renames']);
    return {
      files: out
        .split('\0')
        .filter(Boolean)
        .map((line) => ({ xy: line.slice(0, 2), path: line.slice(3) })),
    };
  }

  function gitFileDiff({ sessionId, path }) {
    if (!path) throw new Error('Path required');
    const git = gitFor(sessionId);
    const diff = (revision) =>
      git(['diff', '--no-ext-diff', '--no-textconv', revision, '--', path], maxDiff + 1);
    const text = diff('HEAD');
    return { diff: (text.trim() ? text : diff('--cached')).slice(0, maxDiff) };
  }

  function gitDiff({ sessionId, commit }) {
    if (!/^[0-9a-f]{4,40}$/.test(commit ?? '')) throw new Error('Invalid commit hash');
    const git = gitFor(sessionId);
    const diff = git(['show', '--no-ext-diff', '--no-textconv', '--unified=3', commit, '--'], maxDiff + 1);
    const out = git(['diff-tree', '--no-commit-id', '-r', '--numstat', commit, '--']).trim();
    const stat = out
      ? out.split('\n').map((line) => {
          const [added, deleted, path] = line.split('\t');
          return { added: +added, deleted: +deleted, path };
        })
      : [];
    return { diff: diff.slice(0, maxDiff), stat };
  }
  return { fs, file, gitLog, gitStatus, gitFileDiff, gitDiff };
}
