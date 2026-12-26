import { openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { syntraEnv } from '../server/env.js';

const db=openAppDatabase(syntraEnv('APP_DB') || 'data/accounts.sqlite');
try {
  const store=await createIdentityStore(db,syntraEnv('NEON_URL') || '');
  const rows=await store.query('SELECT id,email,subject,message,created FROM @support_requests ORDER BY created DESC LIMIT 30');
  console.log(JSON.stringify(rows.map(row=>({...row,created:new Date(Number(row.created)).toISOString()})),null,2));
} finally { db.close(); }
