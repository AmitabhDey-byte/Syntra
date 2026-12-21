import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNeonStore } from '../server/storage.js';

// Model the atomic PostgreSQL writer claim and compare-and-swap operations.
// No production account, database or wallet is used by this test.
function journalDatabase(){
  const rows=new Map();
  let unavailable=false,loseResponse=false;
  const identity={query:async(sql,...params)=>{
    if(unavailable)throw new Error('Database unavailable.');
    if(sql.startsWith('INSERT INTO @market_journals')){
      const [id,state,writer]=params;
      const row=rows.get(id)||{id,state,revision:0};
      row.writer=writer;rows.set(id,row);return [{...row}];
    }
    if(sql.startsWith('UPDATE @market_journals')){
      const [state,,id,writer,revision]=params;
      const row=rows.get(id);
      if(!row||row.writer!==writer||row.revision!==revision)return [];
      row.state=state;row.revision++;
      if(loseResponse){loseResponse=false;throw new Error('Response lost after commit.');}
      return [{revision:row.revision}];
    }
    if(sql.startsWith('SELECT writer'))return [{...rows.get(params[0])}];
    throw new Error('Unexpected query.');
  }};
  return {identity,rows,fail:value=>{unavailable=value;},loseResponse:()=>{loseResponse=true;}};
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
