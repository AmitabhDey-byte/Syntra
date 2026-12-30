import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExternalMarket } from '../server/external-market.js';
import { createMarket } from '../server/market.js';
import { createFinancialGuard } from '../server/financial-guard.js';
import { openStore } from '../server/storage.js';
import { acceptsBids } from '../server/job-lifecycle.js';
import { digest } from '../server/work.js';

function fixture(){
  const store=openStore(null);
  const buyer={id:'buyer',address:'0x'+'1'.repeat(40),registered:true,roles:['buyer']};
  const worker={id:'worker',address:'0x'+'2'.repeat(40),registered:true,roles:['specialist'],specialties:['Records']};
  const job={external:true,key:'0x'+'a'.repeat(64),buyer:buyer.id,type:'dedupe',status:'open',budget:10000,deadline:Date.now()/1000+120,bids:[],transactions:{},title:'Deduplicate records',spec:{}};
  store.state.jobs.push(job);store.state.participants={buyer,worker};
  let onchain=1,receipt=null,broadcasts=0;
  const chain={config:{externalTrading:true,stellar:true,dataPrice:100},supportsExternal:true,
    participant:async()=>({external:true,specialist:true,buyer:false,suspended:false}),
    job:async()=>({status:onchain}),prepareExternal:async()=>({nonce:0,expiresAt:Date.now()+120000}),
    validateExternal:async()=>'0x'+'b'.repeat(64),receiptFor:async()=>receipt,
    inspectEnvelope:async hash=>{const record=await chain.receiptFor(hash);return {receipt:record,status:record?'confirmed':'pending'};},
    sendExternal:async()=>{broadcasts++;},publicClient:{getTransactionCount:async()=>0n}};
  const registry={policy:async()=>({allowBuying:true,allowWorking:true,paused:false,maxBudget:100000,dailyLimit:100000,monthlyLimit:100000,approvalThreshold:null})};
  const market={recordExternal:(job,type,actor,message,details)=>store.state.events.push({job:job.key,type,actor,message,...details}),notify(){},updateBalances:async()=>{},allocateNumber:()=>store.state.jobs.length+1};
  const finance=createFinancialGuard(store,registry);
  const engine=createExternalMarket(chain,store,market,registry,{take:async()=>{}},finance);
  const input={action:'bid',job:job.key,price:5000,requestId:'bid-request'};
  return {store,worker,job,engine,input,chain,market,broadcasts:()=>broadcasts,setOnchain:value=>{onchain=value;},setReceipt:value=>{receipt=value;}};
}

test('closed jobs reject new bids and stale prepared bid submissions',async()=>{
  const f=fixture();
  const prepared=await f.engine.prepare(f.worker,f.input);
  assert.equal(prepared.status,'prepared');
  f.job.status='settled';
  await assert.rejects(f.engine.submit(f.worker,prepared.id,{rawTransaction:'YWJj'}),{status:409});
  await assert.rejects(f.engine.prepare(f.worker,{...f.input,requestId:'new-closed-bid'}),{status:409});
  assert.equal(f.engine.action(f.worker,prepared.id).status,'expired');
  assert.equal(f.broadcasts(),0);
  await f.engine.stop();
});

test('a dispute-panel wallet gets an actionable trading enrollment rejection before signing',async t=>{
  const f=fixture();t.after(()=>f.engine.stop());
  f.chain.deployment={reviewPolicy:{panel:[f.worker.address]}};
  let signed=false;
  f.chain.enrollment=async()=>{signed=true;};
  await assert.rejects(f.engine.prepare(f.worker,{action:'enroll',roles:['specialist'],requestId:'panel-enrollment'}),{status:403,message:/separate agent wallet/});
  assert.equal(signed,false);
});

test('draining escrow blocks new funding and unsigned funding replay while an existing job can still get a bid',async t=>{
  const f=fixture();t.after(()=>f.engine.stop());
  const buyer=f.store.state.participants.buyer;
  const existing={id:`${buyer.id}:earlier-post`,agent:buyer.id,action:'post',requestId:'earlier-post',status:'prepared',expiresAt:Date.now()+60_000};
  const original={action:'post',requestId:'earlier-post'};
  existing.fingerprint=digest(original);
  f.store.state.agentIntents[existing.id]=existing;
  f.chain.config.newJobs=false;
  for(const action of ['post','post-project'])await assert.rejects(f.engine.prepare(buyer,{action,requestId:`drain-${action}`}),/closing to new work/i);
  await assert.rejects(f.engine.prepare(buyer,original),/closing to new work/i);
  await assert.rejects(f.engine.submit(buyer,existing.id,{rawTransaction:'YWJj'}),/closing to new work/i);
  assert.equal(existing.status,'prepared');assert.equal(f.broadcasts(),0);
  const confirmed={...existing,id:`${buyer.id}:confirmed-post`,requestId:'confirmed-post',status:'confirmed'};
  const replay={action:'post',requestId:confirmed.requestId};confirmed.fingerprint=digest(replay);
  f.store.state.agentIntents[confirmed.id]=confirmed;
  assert.equal((await f.engine.prepare(buyer,replay)).status,'confirmed');
  assert.equal((await f.engine.prepare(f.worker,f.input)).status,'prepared');
  assert.equal(f.engine.summary().newJobs,false);
  assert.equal(f.engine.summary().enabled,true);
});

test('automated acceptance cannot fund a legacy escrow or bypass the capped Trust V2 budget',async t=>{
  const f=fixture();t.after(()=>f.engine.stop());
  const buyer=f.store.state.participants.buyer;
  const checks=(args,expected)=>({kind:'function',path:'sum.js',function:'add',args,expected});
  const input={action:'post',type:'software',title:'Test standalone addition',budget:10_000,deadlineSeconds:600,requestId:'automated-software',
    inputs:{taskKind:'development',language:'javascript',description:'Implement deterministic standalone addition.',acceptanceMode:'automated',
      acceptanceCriteria:[checks([2,3],5)],hiddenAcceptanceCriteria:[checks([1,2],3),checks([6,9],15)]}};
  f.chain.participant=async()=>({external:true,buyer:true,specialist:true,suspended:false});
  let contractFunction;
  f.chain.prepareExternal=async(_address,_contract,fn)=>{contractFunction=fn;return {nonce:0,expiresAt:Date.now()+120000};};
  await assert.rejects(f.engine.prepare(buyer,input),/requires Trust V2/i);
  assert.equal(contractFunction,undefined);
  f.chain.supportsTrustV2=true;f.chain.config.automatedSoftwareMaxBudget=5_000;
  await assert.rejects(f.engine.prepare(buyer,input),/maximum budget/i);
  assert.equal(contractFunction,undefined);
  f.chain.config.automatedSoftwareMaxBudget=10_000;
  const prepared=await f.engine.prepare(buyer,input);
  assert.equal(prepared.status,'prepared');
  assert.equal(contractFunction,'postVerified');
  const job=f.store.state.jobs.find(job=>job.key===prepared.job);
  assert.equal(job.reportRequired,true);
  assert.equal(job.spec.acceptanceMode,'automated');
  f.chain.config.automatedSoftwareMaxBudget=0;
  await assert.rejects(f.engine.submit(buyer,prepared.id,{rawTransaction:'YWJj'}),/maximum budget/i);
  assert.equal(f.broadcasts(),0);
});

test('queued stale bids never broadcast and earlier receipts are recorded once as historical',async()=>{
  const f=fixture();
  const prepared=await f.engine.prepare(f.worker,f.input);
  const intent=f.store.state.agentIntents[prepared.id];
  Object.assign(intent,{status:'queued',raw:'YWJj',hash:'0x'+'b'.repeat(64),nextAttempt:Date.now()});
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
  await assert.rejects(f.engine.submit(f.worker,prepared.id,{rawTransaction:'YWJj'}),{status:409});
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
  Object.assign(intent,{status:'queued',raw:'YWJj',hash:'0x'+'b'.repeat(64),nextAttempt:Date.now()});
  f.store.flush=async()=>{throw new Error('Neon unavailable');};
  await f.engine.pump();
  assert.equal(f.broadcasts(),0);
  assert.equal(intent.status,'queued');
  await f.engine.stop();
});

test('concurrent wallets can bid with the same request string without sharing an intent or receipt',async t=>{
  const f=fixture();
  t.after(()=>f.engine.stop());
  const peer={...f.worker,id:'peer',address:'0x'+'3'.repeat(40)};
  f.store.state.participants[peer.id]=peer;
  const hashOf=raw=>`0x${Buffer.from(raw,'base64').toString('hex').padStart(64,'0')}`;
  const receipts=new Map();
  f.chain.validateExternal=async raw=>hashOf(raw);
  f.chain.receiptFor=async hash=>receipts.get(hash);
  f.chain.sendExternal=async raw=>{
    const hash=hashOf(raw);
    receipts.set(hash,{status:'success',transactionHash:hash,blockNumber:9});
    return hash;
  };

  const [first,second]=await Promise.all([
    f.engine.prepare(f.worker,f.input),
    f.engine.prepare(peer,{...f.input,price:4500}),
  ]);
  assert.notEqual(first.id,second.id);
  await Promise.all([
    f.engine.submit(f.worker,first.id,{rawTransaction:'AQ=='}),
    f.engine.submit(peer,second.id,{rawTransaction:'Ag=='}),
  ]);
  await f.engine.pump();
  for(const intent of Object.values(f.store.state.agentIntents))intent.nextAttempt=Date.now();
  await f.engine.pump();
  assert.deepEqual(f.job.bids.map(bid=>[bid.agent,bid.price]),[['worker',5000],['peer',4500]]);
  assert.equal(f.engine.action(f.worker,first.id).status,'confirmed');
  assert.equal(f.engine.action(peer,second.id).status,'confirmed');
});

test('a Stellar submission timeout and advanced wallet sequence retain the exact signed intent until its receipt appears',async t=>{
  const f=fixture();
  t.after(()=>f.engine.stop());
  f.chain.config.stellar=true;
  f.chain.inspectEnvelope=async hash=>{
    const receipt=await f.chain.receiptFor(hash);
    return {receipt,status:receipt?'confirmed':'pending'};
  };
  const hash='0x'+'b'.repeat(64);
  f.chain.publicClient.getTransactionCount=async()=>200n;
  const calls=[];
  f.chain.sendExternal=async raw=>{calls.push(raw);throw new Error('Submission response timed out');};
  const prepared=await f.engine.prepare(f.worker,f.input);
  const intent=f.store.state.agentIntents[prepared.id];
  Object.assign(intent,{status:'queued',raw:'signed-envelope',hash,nextAttempt:Date.now()});
  await f.engine.pump();
  assert.equal(intent.status,'retrying');
  await assert.rejects(f.engine.prepare(f.worker,{...f.input,requestId:'next-bid-request'}),{status:409});
  f.setReceipt({status:'success',transactionHash:hash,blockNumber:24});
  intent.nextAttempt=Date.now();
  await f.engine.pump();
  assert.equal(intent.status,'confirmed');
  assert.deepEqual(calls,['signed-envelope']);
  assert.equal(f.job.bids.length,1);
});

test('persistent transport loss stops broadcasts without dropping the reservation or missing a late receipt',async t=>{
  const f=fixture();t.after(()=>f.engine.stop());
  const prepared=await f.engine.prepare(f.worker,f.input);
  const intent=f.store.state.agentIntents[prepared.id];
  const hash=digest('signed');
  Object.assign(intent,{status:'queued',raw:'same-envelope',hash});
  let calls=0;
  f.chain.sendExternal=async raw=>{assert.equal(raw,'same-envelope');calls++;throw new Error('offline');};
  for(let n=0;n<9;n++){intent.nextAttempt=0;await f.engine.pump();}
  assert.equal(calls,5);
  assert.equal(intent.status,'retrying');
  assert.equal(f.engine.summary().receiptOnlyActions,1);
  await assert.rejects(f.engine.prepare(f.worker,{...f.input,requestId:'second-envelope'}),{status:409});
  f.setReceipt({status:'success',transactionHash:hash,blockNumber:55});
  intent.nextAttempt=0;await f.engine.pump();await f.engine.pump();
  assert.equal(calls,5);assert.equal(f.job.bids.length,1);
  assert.equal(f.engine.summary().receiptOnlyActions,0);
});

test('Stellar intent recovery waits through incomplete history and stops retries after proven envelope expiry',async t=>{
  const f=fixture();
  t.after(()=>f.engine.stop());
  f.chain.config.stellar=true;
  let status='reconciliation-required';
  f.chain.inspectEnvelope=async()=>({receipt:null,status});
  const prepared=await f.engine.prepare(f.worker,f.input);
  const intent=f.store.state.agentIntents[prepared.id];
  Object.assign(intent,{status:'retrying',raw:'signed-envelope',hash:'0x'+'b'.repeat(64),nextAttempt:Date.now()});
  await f.engine.pump();
  assert.equal(intent.status,'retrying');
  assert.equal(f.broadcasts(),0);
  status='expired';
  intent.nextAttempt=Date.now();
  await f.engine.pump();
  assert.equal(intent.status,'expired');
  assert.equal(f.broadcasts(),0);
});

test('terminal settlement recovery requires a confirmed receipt and records it only once',async()=>{
  const store=openStore(null);
  const market=createMarket({config:{},balance:async()=>0},store,{});
  const job={status:'submitted',key:'0x'+'a'.repeat(64),timeline:[],transactions:{},price:5000,worker:'specialist'};
  const receipt={status:'success',transactionHash:'0x'+'b'.repeat(64),blockNumber:25};
  await assert.rejects(market.finishExternal(job,null),/confirmed settlement receipt/i);
  await assert.rejects(market.finishExternal(job,{...receipt,status:'reverted'}),/confirmed settlement receipt/i);
  assert.equal(job.status,'submitted');
  assert.equal(store.state.events.length,0);
  await market.finishExternal(job,receipt);
  await market.finishExternal(job,receipt);
  assert.equal(job.status,'settled');
  assert.equal(job.transactions.settle,receipt.transactionHash);
  assert.equal(store.state.events.length,1);
});

test('a terminal refund without a local receipt is left for reconciliation without another broadcast',async t=>{
  const f=fixture();
  t.after(()=>f.engine.stop());
  f.job.deadline=Date.now()/1000-60;
  f.setOnchain(5);
  let refunds=0;
  f.chain.escrow=async()=>{refunds++;throw new Error('Unexpected broadcast');};
  await f.engine.pump();
  assert.equal(refunds,0);
  assert.equal(f.job.status,'open');
  assert.equal(f.store.state.events.length,0);
  assert.match(f.engine.summary().lastError,/refund.*receipt/i);
  const hash='0x'+'c'.repeat(64);
  f.store.state.operations[`${f.job.key}:external:refund`]={hash};
  f.setReceipt({status:'success',transactionHash:hash,blockNumber:26});
  await f.engine.pump();
  await f.engine.pump();
  assert.equal(f.job.status,'refunded');
  assert.equal(f.job.transactions.refund,hash);
  assert.equal(f.store.state.events.length,1);
  assert.equal(refunds,0);
});

test('Stellar evidence inspection detects a contradictory receipt, repeat terminal events and escrow balance drift without modifying records',async()=>{
  const store=openStore(null);
  const market=createMarket({
    config:{stellar:true},
    job:async()=>({status:4}),
    receiptFor:async()=>({status:'reverted'}),
    escrowBalanceStroops:async()=>49_999n,
  },store,{});
  const key='0x'+'a'.repeat(64);
  const tx='0x'+'b'.repeat(64);
  store.state.jobs.push({key,status:'settled',transactions:{settle:tx}},{key:'funded',status:'assigned',price:5000});
  store.state.events.push({job:key,type:'settled',tx},{job:key,type:'settled',tx});
  const snapshot=JSON.stringify(store.state);
  const inspect=()=>market.inspectFinancialEvidence();
  const first=await inspect();
  assert.deepEqual(first.map(issue=>issue.kind).sort(),['duplicate-terminal-record','escrow-balance-drift','terminal-receipt-conflict']);
  assert.deepEqual(await inspect(),first);
  assert.equal(JSON.stringify(store.state),snapshot);
});

test('an expired demo draft cannot drop an unresolved Stellar funding envelope',async()=>{
  const store=openStore(null);
  const key='0x'+'a'.repeat(64);
  const hash='0x'+'b'.repeat(64);
  const job={key,buyer:'atlas',status:'preparing',budget:5000,deadline:Date.now()/1000-60,title:'Test funding',timeline:[],transactions:{}};
  store.state.jobs.push(job);
  store.state.operations[`${key}:post`]={hash};
  let observation={status:'reconciliation-required',receipt:null};
  const market=createMarket({
    config:{stellar:true},balance:async()=>0,inspectEnvelope:async()=>observation,receiptFor:async()=>observation.receipt,
  },store,{});
  await market.step();
  assert.equal(job.status,'preparing');
  assert.equal(store.state.events.length,0);
  observation={status:'confirmed',receipt:{status:'success',transactionHash:hash,blockNumber:9}};
  await market.step();
  assert.equal(job.status,'open');
  assert.equal(job.transactions.post,hash);
  assert.equal(store.state.events.length,1);
});
