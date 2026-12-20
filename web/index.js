// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const types = new Map(
  Object.entries({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.webmanifest': 'application/manifest+json',
    '.json': 'application/json',
  }),
);

// Only serve files present in the built UI. A URL never becomes a filesystem path.
async function staticAssets(dir) {
  const files = new Map();
  async function visit(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await visit(path);
      if (entry.isFile()) files.set('/' + relative(dir, path).replaceAll('\\', '/'), path);
    }
  }
  try {
    await visit(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!files.has('/index.html')) throw new Error('Missing Codette UI. Run npm run build --prefix client');
  return files;
}

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

function pageNumber(query, key, minimum) {
  if (!query.has(key)) return undefined;
  const value = query.get(key);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum)
    throw new RangeError('Invalid page');
  return Number(value);
}

const reads = new Map([
  ['fs', 'fs'],
  ['file', 'file'],
  ['git/log', 'gitLog'],
  ['git/status', 'gitStatus'],
  ['git/diff', 'gitDiff'],
  ['git/file-diff', 'gitFileDiff'],
]);

async function api(req, res, url, identity, history, workspace, dashboard) {
  if (req.method === 'DELETE' || req.method === 'PUT') {
    const match = /^\/api\/sessions\/([^/]+)(\/name)?$/.exec(url.pathname);
    if (!match || Boolean(match[2]) !== (req.method === 'PUT')) return reply(res, 405);
    const sessionId = decodeURIComponent(match[1]);
    // A refused change (a running session, an unknown id) is a conflict with its reason.
    const change = (run) => run().then((data) => reply(res, 200, data), (error) => reply(res, 409, { error: error.message }));
    if (!match[2]) return change(() => history.remove({ sessionId }, identity));
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) return reply(res, 413);
    }
    const { name } = JSON.parse(body) ?? {};
    if (name !== null && typeof name !== 'string') return reply(res, 400);
    return change(() => history.rename({ sessionId, name }, identity));
  }
  if (dashboard && url.pathname === '/api/session_summaries')
    return reply(
      res,
      200,
      await dashboard.summaries((url.searchParams.get('ids') || '').split(',').filter(Boolean)),
    );
  if (dashboard && url.pathname === '/api/harness_status') return reply(res, 200, await dashboard.status());
  if (url.pathname === '/api/sessions') return reply(res, 200, await history.list(identity));
  const match = /^\/api\/sessions\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (!match) return reply(res, 404, { error: 'Unknown route' });
  const sessionId = decodeURIComponent(match[1]);
  const route = match[2];
  const q = url.searchParams;
  if (route === 'history') {
    const offset = pageNumber(q, 'offset', 0);
    const limit = pageNumber(q, 'limit', 1);
    const data = await history.page({ sessionId, offset, limit }, identity);
    if (!data) return reply(res, 404, { error: 'Unknown conversation' });
    return reply(res, 200, { ...data, incremental: offset > 0 });
  }
  const method = reads.get(route);
  if (!method) return reply(res, 404, { error: 'Unknown route' });
  const data = await workspace[method](
    { sessionId, path: q.get('path'), encPath: q.get('enc_path'), commit: q.get('commit') },
    identity,
  );
  // Authorization and the host read must precede revalidation, including a 304.
  if (route === 'file' || route === 'fs') {
    const tag = '"' + createHash('sha256').update(JSON.stringify(data)).digest('base64url') + '"';
    res.setHeader('ETag', tag);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Vary', 'Authorization, X-Codette-Protocol');
    if (req.headers['if-none-match']?.split(/,\s*/).includes(tag)) return reply(res, 304);
  }
  reply(res, 200, data);
}

// The caller owns the agent and data services. Each upgrade gets a fresh
// connection. The web listener never interprets ACP messages.
export async function serveCodette({
  hostname = '127.0.0.1',
  port = 3000,
  authenticate,
  connectAgent,
  history,
  workspace,
  dashboard,
  assets = fileURLToPath(new URL('../client/dist/', import.meta.url)),
  local = false,
  server: existing,
}) {
  const files = assets ? await staticAssets(assets) : new Map();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has('acp') ? 'acp' : false),
  });
  const server = existing ?? createServer();
  async function request(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      const url = new URL(req.url, 'http://localhost');
      const write =
        local && url.pathname.startsWith('/api/sessions/') && ['DELETE', 'PUT'].includes(req.method);
      if (!write && req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405);
      if (url.pathname.startsWith('/api/')) {
        const identity = await authenticate(req, res);
        if (!identity) return reply(res, 401, { error: 'Unauthorized' });
        await api(req, res, url, identity, history, workspace, dashboard);
        return;
      }
      const file = files.get(url.pathname === '/' ? '/index.html' : url.pathname);
      if (!file) return reply(res, 404);
      let body = await readFile(file);
      if (local && file === files.get('/index.html')) {
        body = body.toString().replace('<head>', '<head><meta name="codette-mode" content="local">');
      }
      res.setHeader('Content-Type', types.get(extname(file)) ?? 'application/octet-stream');
      res.end(body);
    } catch (error) {
      if (error instanceof RangeError || error instanceof SyntaxError || error instanceof URIError)
        return reply(res, 400, { error: 'Invalid request' });
      // Never send filesystem paths, subprocess errors or stack traces to the browser.
      reply(res, 404, { error: 'Resource unavailable' });
    }
  }

  async function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    try {
      const identity = req.url === '/ws' && (await authenticate(req));
      if (!identity || !server.listening)
        return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => ws.terminate());
        Promise.resolve(connectAgent(identity, ws)).catch(() => ws.close(1011, 'Agent unavailable'));
      });
    } catch {
      socket.destroy();
    }
  }

  function closeSockets() {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  }
  // A relay owns its listener, enrollment endpoints and legacy clients.
  // It dispatches only the selected HTTP requests and upgrades here.
  if (existing) return { request, upgrade, close: closeSockets };
  server.on('request', request);
  server.on('upgrade', upgrade);
  server.listen(port, hostname);
  await once(server, 'listening');
  const address = server.address();
  return {
    address,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      closeSockets();
      server.closeAllConnections();
      await closed;
    },
  };
}
