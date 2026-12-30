// LAN team server helpers for the scripts' tests.
import { createLanTeamServer } from '../packages/kernel/dist/index.js';

export async function startLanTeamServer(options) {
  const server = createLanTeamServer(options);
  await server.listen();
  return server;
}

/**
 * fetch() that never reuses a socket. Suites that run the server in a child
 * process block this process in spawnSync for seconds at a time; the server can
 * close an idle keep-alive socket meanwhile, and the next pooled fetch() then
 * fails with ECONNRESET / "other side closed".
 */
export function fetchFresh(url, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('connection', 'close');
  return fetch(url, { ...init, headers });
}
