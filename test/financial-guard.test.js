import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFinancialGuard } from '../server/financial-guard.js';
import { openStore } from '../server/storage.js';

const policy={allowBuying:true,allowWorking:true,paused:false,maxBudget:100,dailyLimit:100,monthlyLimit:180,approvalThreshold:null,ownerManaged:false};
const request=(id,amount,job=id,action='post')=>({id,job,action,amount,requestId:id,fingerprint:`${id}:${amount}`,title:'Test commitment'});
const registryFor=value=>({policy:async()=>({...value}),requireOwner:async(user,agent)=>{
  if(user.id!=='owner'||agent!=='agent')throw Object.assign(new Error('Forbidden'),{status:403});
}});

test('concurrent requests reserve atomically across posting, subcontracting and x402',async()=>{
  const store=openStore(null);
  const guard=createFinancialGuard(store,registryFor(policy));
  const results=await Promise.allSettled([
    guard.reserve('agent',request('first-req',60)),
    guard.reserve('agent',request('second-req',60)),
    guard.reserve('agent',request('third-req',50,'third','offer-swarm')),
  ]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(results.filter(result=>result.status==='rejected').length,2);
  assert.equal(guard.usage('agent').reserved,60);
  await assert.rejects(guard.reservePayment({key:'0x'+'a'.repeat(64),worker:'agent'},50),{status:422});
  assert.ok(guard.report('agent').alerts.some(alert=>alert.kind==='repeated-limit-violations'));
  const replay=await guard.reserve('agent',request('first-req',60));
  assert.equal(replay.amount,60);
  assert.equal(guard.usage('agent').reserved,60);
  guard.release('first-req');
  await guard.reserve('agent',request('fourth-req',100));
  assert.equal(guard.usage('agent').reserved,100);
});

test('per-task, daily and rolling monthly limits include outstanding commitments and confirmed payouts',async()=>{
  const store=openStore(null);
  const guard=createFinancialGuard(store,registryFor({...policy,dailyLimit:150,monthlyLimit:180}));
  await assert.rejects(guard.reserve('agent',request('too-large',101)),{status:422});
  await guard.reserve('agent',request('previous-spend',90));
  guard.spent('previous-spend',90);
  await assert.rejects(guard.reserve('agent',request('daily-limit',70)),{status:422});
  store.state.financialCommitments['previous-spend'].settledAt=Date.now()-2*86400000;
  await guard.reserve('agent',request('new-reserve',80,'same-task','offer-swarm'));
  await assert.rejects(guard.reserve('agent',request('monthly-limit',11)),{status:422});
  await assert.rejects(guard.reserve('agent',request('task-limit',21,'same-task','x402')),{status:422});
  assert.equal(guard.usage('agent').monthly,170);
  guard.release('new-reserve');
  await guard.reserve('agent',request('new-reserve',90,'replacement'));
  assert.equal(guard.usage('agent').monthly,180);
});

test('only an authenticated human owner can approve the exact financial request',async()=>{
  const store=openStore(null);
  const guard=createFinancialGuard(store,registryFor({...policy,ownerManaged:true,approvalThreshold:30}));
  const spending=request('approval-req',60);
  await assert.rejects(guard.reserve('agent',spending),{status:428});
  assert.equal(guard.usage('agent').reserved,0);
  await assert.rejects(guard.decide({id:'stranger'},'agent',spending.requestId,true),{status:403});
  await guard.decide({id:'owner'},'agent',spending.requestId,true);
  await assert.rejects(guard.reserve('agent',{...spending,amount:61,fingerprint:'different'}),{status:409});
  await guard.reserve('agent',spending);
  assert.equal(guard.usage('agent').reserved,60);
  await guard.reserve('agent',spending);
  assert.equal(guard.usage('agent').reserved,60);
});

test('confirmed escrow changes reduce reservations and duplicate settlement records do not increase spending',async()=>{
  const store=openStore(null);
  const guard=createFinancialGuard(store,registryFor(policy));
  const job={key:'job-1',external:true,buyer:'agent',status:'preparing',budget:90};
  await guard.reserve('agent',request('post:job-1',90,'job-1'));
  store.state.jobs.push(job);
  assert.equal(guard.usage('agent').reserved,90);
  Object.assign(job,{status:'assigned',price:60});
  assert.equal(guard.usage('agent').reserved,60);
  job.status='settled';
  store.state.events.push({job:job.key,type:'settled',tx:'tx',time:new Date().toISOString()});
  assert.equal(guard.usage('agent').daily,60);
  store.state.events.push({...store.state.events[0]});
  assert.equal(guard.usage('agent').daily,60);
  assert.equal(guard.usage('agent').reserved,0);
});

test('ambiguous expired subcontract reservations remain held when the engine is restarted',async()=>{
  const store=openStore(null);
  store.state.jobs.push({external:true,key:'job',buyer:'other',worker:'agent',status:'assigned',budget:90,price:70});
  const guard=createFinancialGuard(store,registryFor(policy));
  await guard.reserve('agent',request('swarm:job',35,'job','offer-swarm'));
  store.state.agentIntents={offer:{job:'job',action:'offer-swarm',status:'expired',financialUncertain:true}};
  const restored=createFinancialGuard(store,registryFor(policy));
  assert.equal(restored.usage('agent').reserved,35);
  await assert.rejects(restored.reserve('agent',request('too-much',70)),{status:422});
  store.state.jobs[0].status='refunded';
  assert.equal(restored.usage('agent').reserved,0);
});

test('legacy exposure counts toward new-market rolling limits and wallet-return reservations',async()=>{
  const store=openStore(null);
  const guard=createFinancialGuard(store,registryFor({...policy,dailyLimit:100,monthlyLimit:180}),[
    {agent:'agent',phase:'reserved',amount:40},
    {agent:'agent',phase:'spent',amount:30,settledAt:Date.now()-2*86400000},
    {agent:'unrelated',phase:'reserved',amount:90},
  ]);
  assert.deepEqual(guard.usage('agent'),{perTask:0,daily:40,monthly:70,reserved:40});
  await assert.rejects(guard.reserve('agent',request('legacy-limit',61)),{status:422});
  await guard.reserve('agent',request('legacy-fit',60));
  assert.equal(guard.usage('agent').reserved,100);
});

test('terminal escrow reconciliation checkpoints the updated spending state once',async()=>{
  const store=openStore(null);let saves=0;
  const wrapped={state:store.state,save(){saves++;}};
  const guard=createFinancialGuard(wrapped,registryFor(policy));
  const job={key:'settlement-job',external:true,buyer:'agent',status:'assigned',budget:90,price:60};
  store.state.jobs.push(job);guard.reconcile();
  job.status='settled';store.state.events.push({job:job.key,type:'settled',tx:'receipt',time:new Date().toISOString()});
  const previous=saves;guard.reconcile();
  assert.equal(store.state.financialCommitments[`post:${job.key}`].phase,'spent');
  assert.equal(saves,previous+1);guard.reconcile();assert.equal(saves,previous+1);
});
