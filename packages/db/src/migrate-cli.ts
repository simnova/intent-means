import { createDb } from './connect.js';

const db = await createDb();
await db.close();
console.log('Migrations applied');
