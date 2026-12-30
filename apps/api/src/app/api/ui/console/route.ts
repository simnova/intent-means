import { handleHttpTool, readSessionCookie, readUiSession } from '@intentmeans/engine';
import { isIntentMeansError } from '@intentmeans/kernel';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function resolveBearer(request: Request): Promise<string | null> {
  const header = request.headers.get('authorization');
  if (header?.startsWith('Bearer ')) {
    return header;
  }
  const sessionId = readSessionCookie(request.headers);
  if (!sessionId) {
    return null;
  }
  const runtime = await getRuntime();
  const session = await readUiSession(runtime.db, sessionId);
  const principals = await runtime.db.query(
    `SELECT p.id, p.role, p.project_id, t.token_hash
     FROM principals p
     LEFT JOIN tokens t ON t.project_id = p.project_id AND t.principal_id = p.id AND t.revoked_at IS NULL
     WHERE p.github_user_id = $1 AND p.revoked_at IS NULL
     ORDER BY CASE p.role WHEN 'owner' THEN 0 WHEN 'delegated_closer' THEN 1 ELSE 2 END`,
    [session.githubUserId],
  );
  if (principals[0]) {
    // An active project member is signed in even without GitHub repo read access;
    // GET maps their visible projects and roles.
    return `session:${session.githubUserId}`;
  }
  const repos = await runtime.db.query(
    `SELECT github_repo_id FROM project_repos WHERE archived_at IS NULL`,
  );
  for (const repo of repos) {
    const canRead = await runtime.github.userCanReadRepo(
      session.oauthToken,
      Number(repo.github_repo_id),
    );
    if (canRead) {
      return `session:${session.githubUserId}`;
    }
  }
  return null;
}

function unauthorizedResponse(): Response {
  return Response.json({ error: 'UNAUTHORIZED', message: 'Sign in required' }, { status: 401 });
}

export async function GET(request: Request): Promise<Response> {
  try {
    const runtime = await getRuntime();
    const authorization = request.headers.get('authorization');
    if (authorization?.startsWith('Bearer ')) {
      const result = await handleHttpTool(runtime, 'get_console_state', {}, request.headers);
      return Response.json(result.body, { status: result.status });
    }
    const mapped = await resolveBearer(request);
    if (!mapped) {
      return unauthorizedResponse();
    }
    if (mapped.startsWith('session:')) {
      const session = await readUiSession(runtime.db, readSessionCookie(request.headers));
      const projects = await runtime.db.query(`SELECT id FROM projects ORDER BY name ASC`);
      const visible = [];
      for (const project of projects) {
        const repos = await runtime.db.query(
          `SELECT github_repo_id FROM project_repos WHERE project_id = $1 AND archived_at IS NULL`,
          [project.id],
        );
        let allowed = false;
        let admin = false;
        for (const repo of repos) {
          const repoId = Number(repo.github_repo_id);
          if (await runtime.github.userCanReadRepo(session.oauthToken, repoId)) {
            allowed = true;
            // Ask admin only for readable repos: the live client's userIsAdmin
            // throws on 403/404 repo lookups, and a repo the user cannot read
            // can never make them an admin.
            if (await runtime.github.userIsAdmin(session.oauthToken, repoId)) {
              admin = true;
            }
          }
        }
        const principals = await runtime.db.query(
          `SELECT id, role FROM principals
           WHERE project_id = $1 AND github_user_id = $2 AND revoked_at IS NULL
           ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'delegated_closer' THEN 1 ELSE 2 END`,
          [project.id, session.githubUserId],
        );
        if (allowed || principals[0]) {
          visible.push({
            project_id: project.id,
            role: principals[0]?.role ?? (admin ? 'owner' : 'viewer'),
            can_mutate: Boolean(principals[0] || admin),
          });
        }
      }
      return Response.json({
        authenticated: true,
        user: { login: session.login, github_user_id: session.githubUserId },
        projects: visible,
        read_only: visible.every((entry) => !entry.can_mutate),
      });
    }
    return unauthorizedResponse();
  } catch (error) {
    // Missing/invalid/expired UI sessions surface as UNAUTHORIZED from readUiSession.
    // Only those become 401; unexpected failures must not be disguised as auth failures.
    if (isIntentMeansError(error) && error.code === 'UNAUTHORIZED') {
      return unauthorizedResponse();
    }
    if (isIntentMeansError(error)) {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
    console.error('ui console failed', error instanceof Error ? error.message : error);
    return Response.json({ error: 'INTERNAL', message: 'Internal error' }, { status: 500 });
  }
}
