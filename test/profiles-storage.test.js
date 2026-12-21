import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAppDatabase } from '../server/accounts.js';
import { createProfiles } from '../server/people.js';
import { createIdentityStore } from '../server/identity.js';

test('spectator profiles persist in the local application database', async () => {
  const db = openAppDatabase(':memory:');
  const account = { id: 'a'.repeat(32), name: 'Alex', created: Date.now() };
  try {
    const identity=await createIdentityStore(db,'');
    await identity.query('INSERT INTO @users (id,name,email,salt,password,created) VALUES (?,?,?,?,?,?)',
      account.id,account.name,'profile@example.test','salt','password',account.created);
    const profiles = await createProfiles(db, identity);
    await profiles.update(account, { name: 'Alex Example', handle: 'alex-example', bio: 'Data analyst', visible: true });
    const reopened = await createProfiles(db, identity);
    assert.equal((await reopened.own(account)).bio, 'Data analyst');
    assert.equal((await reopened.visible('alex-example')).id, account.id);
  } finally {
    db.close();
  }
});
