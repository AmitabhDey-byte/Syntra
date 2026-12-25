import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checksum, createAccounts, openAppDatabase, verifyDatabasePermissions } from '../server/accounts.js';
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

test('accounts, profile, stable identity and browser sessions survive a backend restart',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'syntra-identity-'));
  const path=join(folder,'identity.sqlite');
  let db=openAppDatabase(path);
  const request={headers:{},socket:{remoteAddress:'test-client'}};
  const credentials={name:'Persistent Owner',email:'persistence@example.test',password:'long-test-password'};
  try{
    let identity=await createIdentityStore(db,'');
    let accounts=createAccounts(identity,createLimiter(identity,{}),{secureCookie:false});
    const registered=await accounts.authenticate(request,'register',credentials);
    const cookie=registered.cookie.split(';')[0];
    const id=registered.user.id;
    await (await createProfiles(db,identity)).update(registered.user,{name:'Persistent Owner',handle:'persistent-owner',bio:'Saved profile',visible:true});
    db.close();db=openAppDatabase(path);
    identity=await createIdentityStore(db,'');
    accounts=createAccounts(identity,createLimiter(identity,{}),{secureCookie:false});
    assert.equal((await accounts.session({headers:{cookie}})).id,id);
    assert.equal((await (await createProfiles(db,identity)).visible('persistent-owner')).bio,'Saved profile');
    assert.equal((await accounts.authenticate(request,'login',credentials)).user.id,id);
    await assert.rejects(accounts.authenticate(request,'register',credentials),{status:409});
  }finally{db.close();rmSync(folder,{recursive:true,force:true});}
});

test('SQLite database, WAL and SHM files are restricted to the owner on POSIX', () => {
  if (process.platform === 'win32') return;
  const folder = mkdtempSync(join(tmpdir(), 'syntra-db-perms-'));
  const path = join(folder, 'accounts.sqlite');
  try {
    const db = openAppDatabase(path);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY); INSERT INTO sample VALUES (1);');
    verifyDatabasePermissions(path);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    for (const suffix of ['-wal', '-shm']) {
      const file = `${path}${suffix}`;
      if (existsSync(file)) assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    db.close();
    chmodSync(path, 0o644);
    assert.throws(() => verifyDatabasePermissions(path), /owner-only/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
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
