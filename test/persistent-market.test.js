import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNeonStore, openStore } from '../server/storage.js';

// Model the atomic PostgreSQL writer claim and compare-and-swap operations.
// No production account, database or wallet is used by this test.
function journalDatabase(){
  const rows=new Map();
  let unavailable=false,loseResponse=false,loseRead=false;
  const identity={query:async(sql,...params)=>{
    if(unavailable)throw new Error('Database unavailable.');
    if(sql.startsWith('INSERT INTO @market_journals')){
      const [id,state,writer]=params;
      const row=rows.get(id)||{id,state,revision:0};
      row.writer=writer;rows.set(id,row);return [{...row}];
    }
    if(sql.startsWith('UPDATE @market_journals SET writer')){
      const [writer,id]=params;
      const row=rows.get(id);
      if(!row)return [];
      row.writer=writer;
      return [{...row}];
    }
    if(sql.startsWith('UPDATE @market_journals')){
      const [state,,id,writer,revision]=params;
      const row=rows.get(id);
      if(!row||row.writer!==writer||row.revision!==revision)return [];
      row.state=state;row.revision++;
      if(loseResponse){loseResponse=false;throw new Error('Response lost after commit.');}
      return [{revision:row.revision}];
    }
    if(sql.startsWith('SELECT writer')){
      if(loseRead){loseRead=false;throw new Error('Read response lost.');}
      const row=rows.get(params[0]);
      return row ? [{...row}] : [];
    }
    throw new Error('Unexpected query.');
  }};
  return {
    identity,rows,fail:value=>{unavailable=value;},
    loseResponse:()=>{loseResponse=true;},
    loseCommitAndRead:()=>{loseResponse=true;loseRead=true;},
  };
}

test('persistent journal restores jobs, pending payments and spending reservations across deployments',async()=>{
  const db=journalDatabase(),first=await openNeonStore(db.identity,null,'market');
  let second;
  try{
    first.state.jobs.push({key:'job',status:'assigned',external:true,budget:1000});
    first.state.operations.payment={hash:'signed-transaction',raw:'exact-envelope'};
    first.state.financialCommitments={job:{phase:'reserved',amount:1000}};
    first.save();await first.flush();
    second=await openNeonStore(db.identity,null,'market');
    assert.deepEqual(second.state.jobs,first.state.jobs);
    assert.deepEqual(second.state.operations,first.state.operations);
    assert.deepEqual(second.state.financialCommitments,first.state.financialCommitments);
    await assert.rejects(first.flush({requireWriter:true}),{status:503});
    first.state.jobs.push({key:'stale-writer'});first.save();
    await assert.rejects(first.flush(),{status:503});
    assert.equal(first.healthy,false);
    second.state.jobs[0].status='settled';second.save();await second.flush();
    assert.equal(JSON.parse(db.rows.get('market').state).jobs[0].status,'settled');
  }finally{await first.close();await second?.close();}
});

test('journal recognizes a committed checkpoint after both responses were lost and new work was saved', async () => {
  const db = journalDatabase();
  const store = await openNeonStore(db.identity, null, 'market');
  try {
    store.state.seq = 1;
    store.save();
    db.loseCommitAndRead();
    await assert.rejects(store.flush(), { status: 503 });
    assert.equal(db.rows.get('market').revision, 1);

    store.state.seq = 2;
    store.save();
    await store.flush({ requireWriter: true });
    assert.equal(db.rows.get('market').revision, 2);
    assert.equal(JSON.parse(db.rows.get('market').state).seq, 2);
    assert.equal(store.healthy, true);
  } finally {
    await store.close();
  }
});

test('a journal revision mismatch prevents an otherwise clean writer from authorizing a broadcast', async () => {
  const db = journalDatabase();
  const store = await openNeonStore(db.identity, null, 'market');
  try {
    db.rows.get('market').revision++;
    await assert.rejects(store.flush({ requireWriter: true }), { status: 503 });
    assert.equal(store.healthy, false);
  } finally {
    await store.close();
  }
});

test('a file journal admits one writer and preserves the exact checkpoint across reopen', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-journal-'));
  const file = join(folder, 'market.json');
  const first = openStore(file);
  let second;
  try {
    first.state.operations.pending = { hash: 'stable-hash', raw: 'same-envelope' };
    first.save();
    await first.flush({ requireWriter: true });
    assert.throws(() => openStore(file), /another process/i);

    await first.close();
    second = openStore(file);
    assert.deepEqual(second.state.operations, first.state.operations);
    await assert.rejects(first.flush({ requireWriter: true }), { status: 503 });
  } finally {
    await second?.close();
    await first.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('an incomplete file journal fails closed and does not retain a writer lock', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-journal-'));
  const file = join(folder, 'market.json');
  try {
    const valid = JSON.stringify(openStore(null).state);
    writeFileSync(file, JSON.stringify({ protocol: 1, jobs: [] }));
    assert.throws(() => openStore(file), /invalid market journal/i);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { protocol: 1, jobs: [] });

    writeFileSync(file, valid);
    const recovered = openStore(file);
    await recovered.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('an unclean file worker exit releases the lock with the signed intent still durable', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-journal-'));
  const file = join(folder, 'market.json');
  const storage = new URL('../server/storage.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openStore } from ${JSON.stringify(storage)};
    const store = openStore(process.argv[1]);
    store.state.operations.pending = { hash: 'stable-hash', raw: 'same-envelope' };
    store.save();
    await store.flush({ requireWriter: true });
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `, file], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'close');
  let store;
  try {
    const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    assert.equal(ready.toString(), 'ready');
    assert.throws(() => openStore(file), /another process/i);
    child.kill('SIGKILL');
    await exited;

    store = openStore(file);
    assert.deepEqual(store.state.operations.pending, { hash: 'stable-hash', raw: 'same-envelope' });
  } finally {
    child.kill('SIGKILL');
    await exited;
    await store?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a failed file replacement blocks broadcast authorization until the checkpoint is saved', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-journal-'));
  const file = join(folder, 'market.json');
  const store = openStore(file);
  try {
    mkdirSync(file);
    store.state.seq = 1;
    assert.throws(() => store.save());
    await assert.rejects(store.flush({ requireWriter: true }), { status: 503 });
    assert.equal(store.healthy, false);

    rmSync(file, { recursive: true });
    store.save();
    await store.flush({ requireWriter: true });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).seq, 1);
  } finally {
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('Neon preserves bootstrap data and starts from its authoritative row after a corrupt local copy', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-journal-'));
  const file = join(folder, 'market.json');
  const db = journalDatabase();
  let current;
  try {
    const bootstrap = openStore(file);
    bootstrap.state.seq = 7;
    bootstrap.save();
    await bootstrap.close();
    current = await openNeonStore(db.identity, file, 'market');
    assert.equal(current.state.seq, 7);
    current.state.seq = 8;
    current.save();
    await current.flush();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).seq, 7);
    await current.close();

    writeFileSync(file, '{');
    current = await openNeonStore(db.identity, file, 'market');
    assert.equal(current.state.seq, 8);
  } finally {
    await current?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('journal never acknowledges a failed checkpoint and reconciles lost commit responses',async()=>{
  const db=journalDatabase(),store=await openNeonStore(db.identity,null,'market');
  try{
    store.state.seq=1;store.save();db.fail(true);
    await assert.rejects(store.flush(),{status:503});
    assert.equal(store.healthy,false);
    assert.equal(JSON.parse(db.rows.get('market').state).seq,0);
    db.fail(false);db.loseResponse();
    await store.flush();
    assert.equal(store.healthy,true);
    assert.equal(JSON.parse(db.rows.get('market').state).seq,1);
    store.state.seq=2;store.save();
    const first=store.flush();
    store.state.seq=3;store.save();
    await Promise.all([first,store.flush()]);
    assert.equal(JSON.parse(db.rows.get('market').state).seq,3);
  }finally{await store.close();}
});
