import { getHealth } from '../lib/health';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const health = await getHealth();
  return (
    <main>
      <h1>IntentMeans</h1>
      <p>
        Standalone control plane that anchors parallel development to human-owned Intent. Coding
        agents call the MCP and HTTP APIs with a bearer token. GitHub delivers signed webhooks.
      </p>
      <p>
        Health: {health.ok ? 'ok' : 'unavailable'} · database{' '}
        {health.database.ok ? 'ready' : 'error'} ({health.database.backend}) · GitHub{' '}
        {health.github.configured ? 'configured' : 'not configured'}
      </p>
      {!health.database.ok && health.database.error ? <p>{health.database.error}</p> : null}
      <ul>
        <li>
          Health: <code>GET /api/health</code>
        </li>
        <li>
          MCP: <code>POST /api/mcp</code>
        </li>
        <li>
          HTTP tools: <code>POST /v1/&lt;tool&gt;</code>
        </li>
        <li>
          Webhook: <code>POST /api/github/webhook</code>
        </li>
      </ul>
    </main>
  );
}
