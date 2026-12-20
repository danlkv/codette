// SPDX-License-Identifier: Apache-2.0
import { serveCodette } from '../../web/index.js';
import { unpackParam } from '../../shared/crypto.js';

// Authorization pins a request to a specific HostContext, including its RPC
// table. A takeover during a read must never redirect it to another socket.
export function serveRelay({ server, assets, authenticate }) {
  function call({ host, response }, method, params) {
    return new Promise((resolve, reject) => {
      const id = host.rpc.call(host.ws, method, params, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
      response.once('close', () => host.rpc.cancel(id));
    });
  }

  const workspace = {};
  for (const method of ['file', 'fs', 'gitFileDiff', 'gitLog', 'gitStatus', 'gitDiff']) {
    workspace[method] = ({ sessionId, path, encPath, commit }, identity) => {
      if (path !== null) throw new RangeError('Expected encrypted path');
      const params = { sessionId };
      if (encPath) Object.assign(params, unpackParam(encPath));
      if (method === 'gitDiff') params.commit = commit;
      return call(identity, 'get_' + method.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), params);
    };
  }
  return serveCodette({
    server,
    assets,
    authenticate,
    connectAgent: ({ host }, ws) => host.channels.open(ws),
    history: {
      list: (identity) => call(identity, 'get_sessions', {}),
      page: (params, identity) => call(identity, 'get_session_history', params),
    },
    workspace,
  });
}
