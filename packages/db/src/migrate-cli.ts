import { createDb } from './connect';

const db = await createDb();
await db.close();
console.log('Migrations applied');
