-- Seeded demo principals used positive placeholder GitHub IDs that could collide with
-- real GitHub accounts. GitHub user IDs are always positive, so move seed placeholders
-- to negative IDs. A real owner must be bound by GitHub-username invite or by an
-- operator update to a verified positive GitHub user id.
--
-- Scoped to known seeded principal IDs so legitimately invited real users are never
-- rewritten, even if they happen to share a legacy numeric placeholder.

UPDATE principals
SET github_user_id = -github_user_id
WHERE github_user_id > 0
  AND (
    (project_id = 'prj_openclinxr' AND id = 'own_patrick' AND github_user_id = 1)
    OR (project_id = 'prj_openclinxr' AND id = 'cls_maya' AND github_user_id = 2)
    OR (project_id = 'prj_openclinxr' AND role = 'worker' AND github_user_id = 3
        AND id IN ('wrk_engineer', 'wrk_claude', 'wrk_codex', 'wrk_grok', 'wrk_opencode', 'wrk_antigravity'))
    OR (project_id = 'prj_openclinxr' AND role = 'delegated_closer' AND github_user_id BETWEEN 20 AND 99
        AND id LIKE 'cls_%' AND id <> 'cls_maya')
    OR (project_id = 'prj_opencloudxr' AND id = 'own_patrick' AND github_user_id = 1)
    OR (project_id = 'prj_opencloudxr' AND id = 'wrk_engineer' AND github_user_id = 3)
    OR (project_id = 'prj_intentmeans' AND id = 'own_intentmeans' AND github_user_id = 11)
    OR (project_id = 'prj_intentmeans' AND id = 'wrk_intentmeans_engineer' AND github_user_id = 12)
  );
