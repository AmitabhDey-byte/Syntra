import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExternalMarket } from '../server/external-market.js';
import { createFinancialGuard } from '../server/financial-guard.js';
import { openStore } from '../server/storage.js';
import { acceptsBids } from '../server/job-lifecycle.js';

function fixture(){
  const store=openStore(null);
  const buyer={id:'buyer',address:'0x'+'1'.repeat(40),registered:true,roles:['buyer']};
  const worker={id:'worker',address:'0x'+'2'.repeat(40),registered:true,roles:['specialist'],specialties:['Records']};
  const job={external:true,key:'0x'+'a'.repeat(64),buyer:buyer.id,type:'dedupe',status:'open',budget:10000,deadline:Date.now()/1000+120,bids:[],transactions:{},title:'Deduplicate records',spec:{}};
  store.state.jobs.push(job);store.state.participants={buyer,worker};
  let onchain=1,receipt=null,broadcasts=0;
  const chain={config:{externalTrading:true,local:true,stellar:false,dataPrice:100},supportsExternal:true,
    participant:async()=>({external:true,specialist:true,buyer:false,suspended:false}),
    job:async()=>({status:onchain}),prepareExternal:async()=>({nonce:0,expiresAt:Date.now()+120000}),
    validateExternal:async()=>'0x'+'b'.repeat(64),receiptFor:async()=>receipt,
    sendExternal:async()=>{broadcasts++;},publicClient:{getTransactionCount:async()=>0n}};
  const registry={policy:async()=>({allowBuying:true,allowWorking:true,paused:false,maxBudget:100000,dailyLimit:100000,monthlyLimit:100000,approvalThreshold:null})};
  const market={recordExternal:(job,type,actor,message,details)=>store.state.events.push({job:job.key,type,actor,message,...details}),notify(){},updateBalances:async()=>{}};
  const finance=createFinancialGuard(store,registry);
  const engine=createExternalMarket(chain,store,market,registry,{take:async()=>{}},finance);
  const input={action:'bid',job:job.key,price:5000,requestId:'bid-request'};
  return {store,worker,job,engine,input,broadcasts:()=>broadcasts,setOnchain:value=>{onchain=value;},setReceipt:value=>{receipt=value;}};
}

test('closed jobs reject new bids and stale prepared bid submissions',async()=>{
  const f=fixture();
  const prepared=await f.engine.prepare(f.worker,f.input);
  assert.equal(prepared.status,'prepared');
  f.job.status='settled';
  await assert.rejects(f.engine.submit(f.worker,prepared.id,{rawTransaction:'0x1234'}),{status:409});
  await assert.rejects(f.engine.prepare(f.worker,{...f.input,requestId:'new-closed-bid'}),{status:409});
  assert.equal(f.engine.action(f.worker,prepared.id).status,'expired');
  assert.equal(f.broadcasts(),0);
  await f.engine.stop();
});

test('queued stale bids never broadcast and earlier receipts are recorded once as historical',async()=>{
  const f=fixture();
  const prepared=await f.engine.prepare(f.worker,f.input);
  const intent=f.store.state.agentIntents[prepared.id];
  Object.assign(intent,{status:'queued',raw:'0x1234',hash:'0x'+'b'.repeat(64),nextAttempt:Date.now()});
  f.job.status='settled';
  await f.engine.pump();
  assert.equal(intent.status,'expired');
  assert.equal(f.broadcasts(),0);
  f.setReceipt({status:'success',transactionHash:intent.hash,blockNumber:1});
  await f.engine.pump();
  assert.equal(f.job.status,'settled');
  assert.equal(f.job.bids.length,1);
  assert.equal(f.job.bids[0].historical,true);
  await f.engine.pump();
  assert.equal(f.job.bids.length,1);
  assert.equal(f.broadcasts(),0);
  await f.engine.stop();
});

test('on-chain closing status overrides stale open journal and pending assignment closes discovery',async()=>{
  const f=fixture();
  const prepared=await f.engine.prepare(f.worker,f.input);
  f.setOnchain(4);
  await assert.rejects(f.engine.submit(f.worker,prepared.id,{rawTransaction:'0x1234'}),{status:409});
  assert.equal(f.broadcasts(),0);
  assert.equal(acceptsBids(f.store.state,f.job),false);
  f.job.biddingClosed=false;f.setOnchain(1);
  f.store.state.agentIntents.assignment={job:f.job.key,action:'assign',status:'queued'};
  assert.equal(acceptsBids(f.store.state,f.job),false);
  await assert.rejects(f.engine.prepare(f.worker,{...f.input,requestId:'assignment-pending'}),{status:409});
  await f.engine.stop();
});

test('the engine never broadcasts a signed bid if journal durability fails',async()=>{
  const f=fixture();
  const prepared=await f.engine.prepare(f.worker,f.input);
  const intent=f.store.state.agentIntents[prepared.id];
  Object.assign(intent,{status:'queued',raw:'0x1234',hash:'0x'+'b'.repeat(64),nextAttempt:Date.now()});
  f.store.flush=async()=>{throw new Error('Neon unavailable');};
  await f.engine.pump();
  assert.equal(f.broadcasts(),0);
  assert.equal(intent.status,'queued');
  await f.engine.stop();
});
