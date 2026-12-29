// Starts a LAN team server for the scripts' tests.
import { createLanTeamServer } from '../packages/kernel/dist/index.js';

export async function startLanTeamServer(options) {
  const server = createLanTeamServer(options);
  await server.listen();
  return server;
}
