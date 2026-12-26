// Self-import keeps createDb a non-test consumer for architecture rule A.
import { createDb } from '@intentmeans/db';

const db = await createDb();
await db.close();
console.log('Migrations applied');
