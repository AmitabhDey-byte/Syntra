import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { checksum, createAccounts, openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { createLimiter } from '../server/limits.js';
import { createProfiles } from '../server/people.js';

test('existing SQLite accounts and cookies survive the profile migration', async () => {
  const db = openAppDatabase(':memory:');
  try {
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL,
      password TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);`);
    const id='a'.repeat(32);
    const token='b'.repeat(64);
    db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?)').run(id,'Existing Spectator','existing@relay.test','salt','hash',Date.now());
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(checksum(token),id,Date.now()+30000);
    const identity=await createIdentityStore(db,'');
    const accounts=createAccounts(identity,createLimiter(identity,{}),{secureCookie:false});
    const profiles=await createProfiles(db,identity,{});
    const user=await accounts.session({headers:{cookie:`relay_session=${token}`}});
    assert.equal(user.id,id);
    assert.equal((await profiles.own(user)).visible,false);
    await profiles.update(user,{name:'Legacy Spectator',handle:'legacy-id',bio:'An existing profile.',visible:true});
    assert.equal((await profiles.visible('legacy-id')).id,id);
    assert.equal((await profiles.visible(id)).name,'Legacy Spectator');
  } finally { db.close(); }
});

test('the Upstash limiter uses an atomic expiry command and stops on service failure', async () => {
  const commands=[];
  let fail=false;
  const fn=mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(String(url),'https://relay-redis.test/');
    assert.equal(options.headers.authorization,'Bearer fixture-token');
    const args=JSON.parse(options.body);
    commands.push(args);
    assert.equal(args[0],'EVAL');
    assert.match(args[1],/INCR.*\n.*PEXPIRE/);
    assert.equal(args[2],1);
    assert.match(args[3],/^fixture:[a-f0-9]{64}$/);
    return fail?Response.json({}, {status:503}):Response.json({result:commands.length});
  });
  try {
    const limiter=createLimiter(null,{url:'https://relay-redis.test',token:'fixture-token',prefix:'fixture'});
    await limiter.take('account@example.test',1,500);
    await assert.rejects(limiter.take('account@example.test',1,500),{status:429});
    fail=true;
    await assert.rejects(limiter.take('account@example.test',1,500),{status:503});
    assert.equal(commands[0][4],500);
  } finally { fn.mock.restore(); }
});
