import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'apps/admin/dist');
const publicDir = path.join(root, 'public');

if (!existsSync(dist)) {
  console.error('apps/admin/dist is missing; build @intentmeans/admin first');
  process.exit(1);
}

mkdirSync(publicDir, { recursive: true });
cpSync(dist, publicDir, { recursive: true });
