import { createLanTeamServer } from '@intentmeans/kernel';

export type LanTeamServer = ReturnType<typeof createLanTeamServer>;
export type LanTeamServerOptions = NonNullable<Parameters<typeof createLanTeamServer>[0]>;

/** Creates a LAN team server and waits until it accepts requests. */
export async function startLanTeamServer(
  options: LanTeamServerOptions = {},
): Promise<LanTeamServer> {
  const server = createLanTeamServer(options);
  await server.listen();
  return server;
}
