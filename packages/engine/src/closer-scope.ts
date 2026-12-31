import type { SqlClient } from '@intentmeans/db';
import { IntentMeansError } from '@intentmeans/kernel';
import { asNumber, rowIntent, rowProfile } from './json.js';

export type CloserScope = { constraint_ids: string[]; surfaces: string[] };

export async function assertCloserScopeKnown(
  db: SqlClient,
  projectId: string,
  closerScope: CloserScope,
  options?: { skipConstraintCheckWhenIntentVersionZero?: boolean },
): Promise<void> {
  const projectRows = await db.query(`SELECT * FROM projects WHERE id = $1`, [projectId]);
  const project = projectRows[0];
  if (!project) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown project');
  }
  const profile = rowProfile(project);
  const intentVersion = asNumber(project.intent_version);
  const skipConstraintCheck =
    options?.skipConstraintCheckWhenIntentVersionZero === true && intentVersion === 0;

  let unknownConstraints: string[] = [];
  if (!skipConstraintCheck) {
    let intentConstraints: { id: string; status: string }[] = [];
    if (intentVersion === 0) {
      intentConstraints = [];
    } else {
      const intentRows = await db.query(
        'SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2',
        [projectId, intentVersion],
      );
      const intentRow = intentRows[0];
      if (!intentRow) {
        throw new IntentMeansError('NOT_FOUND', 'Intent version missing');
      }
      intentConstraints = rowIntent(intentRow).constraints;
    }
    const activeConstraintIds = new Set(
      intentConstraints
        .filter((constraint) => constraint.status === 'active')
        .map((constraint) => constraint.id),
    );
    unknownConstraints = [
      ...new Set(closerScope.constraint_ids.filter((id) => !activeConstraintIds.has(id))),
    ];
  }

  const surfaceIds = new Set(profile.surfaces.map((surface) => surface.id));
  const unknownSurfaces = [...new Set(closerScope.surfaces.filter((id) => !surfaceIds.has(id)))];
  if (unknownConstraints.length > 0 || unknownSurfaces.length > 0) {
    const parts: string[] = [];
    if (unknownConstraints.length > 0) {
      parts.push(
        `closer_scope references unknown or inactive constraints: ${unknownConstraints.join(', ')}`,
      );
    }
    if (unknownSurfaces.length > 0) {
      parts.push(`closer_scope references unknown surfaces: ${unknownSurfaces.join(', ')}`);
    }
    throw new IntentMeansError('VALIDATION_ERROR', parts.join('; '));
  }
}
