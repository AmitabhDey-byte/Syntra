import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGeminiPlanner, createWorker, openWorkerStore } from '../scripts/agent-worker.js';
import { createNvidiaPlanner } from '../scripts/nvidia-planner.js';
import { costOf, normalizeUsage, rateCard, routeModel, quoteJob, allocateMilestones } from '../scripts/worker-economics.js';
import { earningsTable, reconcileStatement } from '../scripts/worker-ledger.js';
import { simulateEconomics } from '../scripts/simulate-economics.js';
import { digest } from '../server/work.js';
import { createWorkerExecution } from '../server/worker-execution.js';
import { earningsDashboard } from '../scripts/earnings-dashboard.js';

const key=digest('job'),escrow='fixture',address='wallet',now=1800000000000;
const job={key,type:'software',budget:100000,hasSourceFiles:false,status:'open',acceptsBids:true,
  deadline:now/1000+1300,spec:{language:'javascript',taskKind:'development',acceptanceCriteria:[]}};
const standard={input:1000000,output:2000000,cached:500000};
const primary={modelId:'test:primary'},alternative={modelId:'test:other'};
const card=rateCard({minimumProfit:1200,capacity:2,models:{
  [primary.modelId]:standard,[alternative.modelId]:{input:1200000,output:2200000}}});
const proposal={accept:true,technicalApproach:'Write and validate a small standalone function.',deliveryEstimateSeconds:120};
const profile={agent:{id:'worker',address,roles:['specialist']},policy:{allowWorking:true},network:{escrow}};
const makeQuote=(options={})=>{
  const route=phase=>routeModel({phase,job,planners:[primary],card});
  return quoteJob({job,queue:{candidates:[job],commitments:0},minPrice:1000,now,card,remainingCalls:8,
    proposal:route('proposal'),execution:route('delivery'),retry:route('delivery'),...options});
};

test('token accounting bills cached inputs once, includes thinking, rounds up, and preserves unknowns',()=>{
  const usage=normalizeUsage({input:100,output:70,thoughts:10,cached:40,total:180});
  assert.equal(costOf(usage,standard),240);
  assert.equal(costOf(usage,{input:1,output:1}),1);
  assert.equal(costOf(usage),null);
  assert.equal(costOf(normalizeUsage(),standard),null);
  assert.equal(costOf(normalizeUsage(),{input:0,output:0}),0);
  for(const bad of [{cached:101},{input:-1},{output:.5},{total:190},{thoughts:'4'}])
    assert.equal(costOf(normalizeUsage({...usage,...bad}),standard),null);
  assert.equal(costOf(normalizeUsage({input:100000000,output:100000000}),{input:1e9,output:1e9}),200000000000);
  for(const bad of [{models:{}},{capacity:0},{capacity:9},{minimumProfit:-1},{routeFallbacks:1},
    {models:{'test:bad':{input:-1,output:1}}},{models:{'test:bad':{input:1}}},{typo:123}])
    assert.throws(()=>rateCard({...card,...bad}),/economics/);
});

test('planner metering captures actual provider fields even for rejected or unusable completions',async()=>{
  const gemini=createGeminiPlanner({key:'fixture',model:'fast',fetcher:async()=>Response.json({
    usageMetadata:{promptTokenCount:120,candidatesTokenCount:24,totalTokenCount:150,cachedContentTokenCount:10,thoughtsTokenCount:6},
    candidates:[{finishReason:'MAX_TOKENS'}]})});
  const nvidia=createNvidiaPlanner({key:'fixture',model:'lab/model',fetcher:async()=>Response.json({
    usage:{prompt_tokens:40,completion_tokens:7,total_tokens:47,prompt_tokens_details:{cached_tokens:4}},
    choices:[{finish_reason:'stop',message:{content:'invalid'}}]})});
  const rows=[];
  for(const planner of [gemini,nvidia])assert.equal(await planner(job,undefined,'proposal',u=>rows.push(normalizeUsage(u))),null);
  assert.equal(gemini.modelId,'gemini:fast');
  assert.equal(nvidia.modelId,'nvidia:lab/model');
  assert.deepEqual(rows.map(r=>costOf(r,standard)),[175,52]);
});

test('routing uses only authorized planners and relevant measured outcomes',()=>{
  const history=Array.from({length:10},()=>({model:primary.modelId,phase:'delivery',family:'javascript/development',
    result:'invalid',durationMs:300000,usage:normalizeUsage({input:1,output:2})}));
  const pick=options=>routeModel({phase:'delivery',job,planners:[primary,alternative],card,history,...options});
  assert.equal(pick().planner,primary);
  assert.equal(pick({retry:true}).planner,alternative);
  const allowed={...card,routeFallbacks:true};
  assert.equal(pick({card:allowed}).planner,alternative);
  assert.equal(pick({card:allowed,history:[]}).planner,primary);
  assert.equal(pick({card:allowed,phase:'decomposition'}).planner,primary);
  assert.equal(pick({card:allowed,planners:[primary]}).duration,300);
  assert.equal(pick({planners:[{modelId:'missing:rate'}]}),undefined);
});

test('forecasts respect deadlines, demand, distinct sibling capacity, rolling calls and bounded margins',()=>{
  const base=makeQuote();
  assert.equal(base.compute,17000);
  assert.equal(base.floor,18200);
  assert.ok(base.price>=base.floor&&base.price<=job.budget);
  const busy={commitments:1,candidates:[job,job,job]};
  assert.ok(makeQuote({queue:busy}).price>base.price);
  assert.equal(makeQuote({remainingCalls:2,queue:busy}).reason,'capacity');
  assert.equal(makeQuote({job:{...job,deadline:now/1000+300},queue:busy}).reason,'deadline');
  assert.equal(makeQuote({job:{...job,budget:18199}}).reason,'break-even');
  assert.equal(makeQuote({job:{...job,budget:18200}}).price,18200);
  assert.equal(makeQuote({priorCost:null}).reason,'unknown-cost');
  assert.equal(makeQuote({execution:undefined}).reason,'unknown-cost');
  const queue={...busy,commitments:2,distinctBidProjects:['project']};
  assert.equal(makeQuote({queue}).reason,'capacity');
  assert.equal(makeQuote({job:{...job,projectId:'project'},queue}).forecast.slots,1);
  assert.equal(makeQuote({modules:3,specialistCap:2999}).reason,'delegation-cap');
  const lead=makeQuote({job:{...job,budget:21200},modules:3,specialistCap:99999});
  assert.equal(lead.profit,1200);
  assert.equal(lead.specialists,3000);
  assert.deepEqual(allocateMilestones(7001,[1,3]),[2250,4751]);
  assert.deepEqual(allocateMilestones(5001,[1,1]),[2501,2500]);
  assert.throws(()=>allocateMilestones(2999,[1,1,1]));
});

function workerFixture(t,options={}){
  const store=openWorkerStore(':memory:');t.after(()=>store.close());
  const queue={candidates:[job],assigned:[],commitments:0};
  const requests=[],logs=[],actions=[];
  let time=now;
  const client={account:{address},token:'fixture',expires:now+1e7,
    request:async path=>{
      requests.push(path);
      if(path.includes('/me?'))return profile;
      if(path.includes('work-queue'))return queue;
      if(path.includes('/actions?'))return {items:[]};
      if(path.endsWith('/work-input'))return {spec:job.spec};
      if(path.endsWith(key))return queue.assigned[0]??queue.candidates[0];
      assert.fail('Unexpected network path '+path);
    },
    broadcastAction:async(action,payload)=>{actions.push({action,payload});return {status:'confirmed'};}};
  const plan=Object.assign(async(_,signal,phase,report)=>{
    report({input:200,output:25,total:225});
    time+=453;
    return phase==='proposal'?{...proposal,price:1}: {accept:true,output:{files:{'f.js':'function f(){}'}}};
  },primary);
  const worker=createWorker({store,client,minPrice:1000,economics:card,now:()=>time,print:m=>logs.push(m),plan,
    validate:async(_,candidate)=>candidate.output,...options});
  return {store,queue,client,requests,logs,actions,worker,advance:n=>time+=n};
}

test('uneconomic jobs decline before any model call or signing and leave a local explanation',async t=>{
  const f=workerFixture(t);
  f.queue.candidates=[{...job,budget:16000}];
  await f.worker.tick();
  await f.worker.tick();
  assert.equal(f.store.usage(now),0);
  assert.equal(f.actions.length,0);
  assert.equal(f.store.economics.report().jobs[0].status,'break-even');
  assert.equal(f.logs.length,1);
  assert.equal(f.requests.filter(path=>path.endsWith(key)).length,1);
});

test('worker bids with a private quote, meters both phases, and reconciles a partial payout just once',async t=>{
  const f=workerFixture(t);
  await f.worker.tick();
  const price=f.actions[0].payload.price;
  assert.ok(price>1000&&price<job.budget&&price!==90000);
  assert.deepEqual(Object.keys(f.actions[0].payload).sort(),['deliveryEstimateSeconds','job','price','technicalApproach']);
  assert.equal(f.store.read(key).plan.price,price);
  f.queue.candidates=[];
  f.queue.assigned=[{...job,status:'assigned',worker:'worker',price}];
  await f.worker.tick();
  assert.deepEqual(f.actions.map(a=>a.action),['bid','submit']);
  const ledger=f.store.economics;
  assert.equal(ledger.report().jobs[0].net,null);
  let count=0;
  f.client.request=async(path,body)=>{
    assert.equal(path,'/api/agent/jobs/'+key+'/execution');
    assert.deepEqual(body,{op:'economics'});
    count++;
    return {job:key,address,escrow,assigned:true,offer:price,status:'settled',
      award:{key,status:'settled',paid:12500,price,receipt:digest('receipt'),budget:job.budget}};
  };
  await ledger.sync(f.client,profile);
  await ledger.sync(f.client,profile);
  assert.equal(count,1);
  const report=ledger.report();
  const row=report.jobs[0];
  assert.equal(row.compute,500);
  assert.equal(row.net,12000);
  assert.equal(row.marginPercent,96);
  assert.deepEqual(row.attempts.map(a=>[a.phase,a.durationMs]),[['proposal',453],['delivery',453]]);
  assert.doesNotMatch(JSON.stringify(report),/technicalApproach|function f|fixture-key/);
  assert.match(earningsTable(report),/0\.012000/);
});

test('model errors consume calls, unresolved costs block additional proposals and no error text is retained',async t=>{
  const f=workerFixture(t,{plan:Object.assign(async()=>{throw new Error('private provider error');},primary)});
  await assert.rejects(f.worker.tick(),/private provider/);
  f.advance(61000);
  await f.worker.tick();
  const report=f.store.economics.report();
  assert.equal(report.jobs[0].status,'unknown-cost');
  assert.equal(report.jobs[0].compute,null);
  assert.equal(report.jobs[0].attempts[0].result,'error');
  assert.doesNotMatch(JSON.stringify(report),/private provider/);
  assert.equal(f.store.usage(now+61000),1);
});

test('restart preserves retry costs, interrupted calls and deliberately free models without inferring free missing usage',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'syntra-cost-'));
  let second;
  t.after(()=>{second?.close();rmSync(dir,{recursive:true,force:true});});
  const file=join(dir,'worker.sqlite');
  const first=openWorkerStore(file);
  const call=first.economics.start(escrow,job,'proposal',primary,card,now);
  call.report({input:50,output:25});call.end('invalid',now+10);call.end('passed',now+11);
  first.economics.start(escrow,job,'proposal',primary,card,now+12);
  first.close();
  second=openWorkerStore(file);
  const ledger=second.economics;
  const zero=rateCard({models:{'test:primary':{input:0,output:0}}});
  ledger.start('other',job,'delivery',primary,zero,now+15).end('passed',now+35);
  const rows=ledger.report().jobs;
  assert.equal(rows[0].compute,0);
  assert.equal(rows[1].compute,null);
  assert.equal(rows[1].knownCost,100);
  assert.equal(rows[1].retries,1);
  assert.equal(rows[1].attempts[0].result,'invalid');
  assert.equal(rows[1].attempts[1].result,'pending');
  assert.equal(ledger.history(escrow,job,'proposal',[primary]).length,1);
});

test('economics simulation is deterministic and accounts for every decision at all requested sizes',()=>{
  for(const size of [100,1000,10000]){
    const run=simulateEconomics(size);
    assert.equal(run.agents,run.bids+Object.values(run.declines).reduce((a,b)=>a+b,0));
    assert.equal(run.net,run.received-run.compute-run.specialists);
    assert.ok(run.delegated>0&&run.awards>=run.delegated&&run.awards<=run.bids);
    assert.equal(Object.keys(run.routes).length,2);
    if(size===100)assert.deepEqual(run,simulateEconomics(size));
  }
});

test('a refunded lead retains specialist expenses, tracks held funds and counts no pending refund as income',async t=>{
  const store=openWorkerStore(':memory:');t.after(()=>store.close());
  const ledger=store.economics;
  const agent=profile.agent;
  const tx=digest('fund');
  const parent={...job,external:true,worker:agent.id,status:'refunded',price:90000,
    transactions:{refund:digest('refund')},leadProjectId:'project',output:{private:'never display this'}};
  const a={key:digest('a'),parentJob:key,projectId:'project',buyer:agent.id,worker:'specialist',
    budget:40000,price:35000,status:'settled',transactions:{fund:tx,settle:digest('paid')},
    disputeResolution:{workerAmount:31000,buyerAmount:4000}};
  const b={...a,key:digest('b'),budget:30000,price:21000,status:'disputed',transactions:{fund:tx,assign:digest('b-award')}};
  const project={key:'project',budget:70000,children:[a.key,b.key],parentJob:key,buyer:agent.id,status:'funded',fundingTransaction:tx};
  const state={jobs:[parent,a,b],participants:{worker:agent,outsider:{address:'other'}},projects:{project}};
  const server=createWorkerExecution({store:{state},chain:{deployment:{escrow}}});
  const client={account:{address},request:async(path,body)=>server.handle(agent,key,body)};
  await assert.rejects(server.handle({id:'outsider',address:'other'},key,{op:'economics'}),{status:403});
  const snapshot=await server.handle(agent,key,{op:'economics'});
  assert.doesNotMatch(JSON.stringify(snapshot),/never display this|acceptanceCriteria/);
  const check=value=>reconcileStatement(value,{key,escrow,address});
  for(const bad of [{address:'different'},{escrow:'different'},{job:digest('other')},
    {project:{...snapshot.project,children:[snapshot.project.children[0],snapshot.project.children[0]]}},
    {project:{...snapshot.project,budget:40000}},{award:{...snapshot.award,paid:1}},{award:{...snapshot.award,receipt:null}}])
    assert.throws(()=>check({...snapshot,...bad}),/inconsistent/);
  const call=ledger.start(escrow,job,'decomposition',primary,card,now);
  call.report({input:350,output:50});call.end('passed',now+1000);
  ledger.track(escrow,key);
  await ledger.sync(client,profile);
  const interim=ledger.report().jobs[0];
  assert.equal(interim.settlement.spent,31000);
  assert.equal(interim.settlement.held,21000);
  assert.equal(interim.settlement.returned,18000);
  assert.equal(interim.net,null);
  const stale={...snapshot,project:null};
  assert.equal((await ledger.sync({...client,request:async()=>stale},profile)).updated,0,
    'an older response cannot erase a funded project');
  assert.deepEqual(ledger.report().jobs[0],interim);
  const changed=structuredClone(snapshot);
  changed.project.children[0].paid=1;
  assert.equal((await ledger.sync({...client,request:async()=>changed},profile)).updated,0);
  assert.deepEqual(ledger.report().jobs[0],interim);
  b.status='refunded';
  assert.equal((await ledger.sync(client,profile)).updated,0,'missing evidence cannot erase prior snapshot');
  assert.deepEqual(ledger.report().jobs[0],interim);
  b.transactions.refund=digest('child refund');
  assert.equal((await ledger.sync(client,profile)).updated,1);
  const row=ledger.report().jobs[0];
  assert.equal(row.settlement.received,0);
  assert.equal(row.settlement.spent,31000);
  assert.equal(row.settlement.returned,39000);
  assert.equal(row.net,-31450);
  assert.equal(row.marginPercent,null);
  assert.equal(ledger.report().totals.net,-31450);
});

test('a confirmed competing award closes an unsuccessful proposal at its metered cost',async t=>{
  const f=workerFixture(t);
  await f.worker.tick();
  const other={...job,external:true,status:'assigned',worker:'other',transactions:{assign:digest('award')},
    bids:[{agent:'worker',price:f.actions[0].payload.price,tx:digest('bid')}]};
  const state={jobs:[other],participants:{worker:profile.agent}};
  const server=createWorkerExecution({store:{state},chain:{deployment:{escrow}}});
  f.client.request=async(path,body)=>server.handle(profile.agent,key,body);
  await f.store.economics.sync(f.client,profile);
  assert.equal(f.store.economics.report().jobs[0].status,'outbid');
  assert.equal(f.store.economics.report().totals.net,-250);
});

test('rate card authorization is checked again if capacity or rates change before signing',async t=>{
  const f=workerFixture(t);
  let reads=0;
  const request=f.client.request;
  f.client.request=async path=>{
    if(path.includes('work-queue')&&++reads===2)return {...f.queue,commitments:1};
    return request(path);
  };
  await f.worker.tick();
  assert.equal(f.actions.length,0);
  const original=f.store.read(key).plan;
  const worker=createWorker({store:f.store,client:f.client,minPrice:1000,now:()=>now,plan:primary,
    economics:{...card,minimumProfit:90000},print:()=>{}});
  await worker.tick();
  assert.equal(f.actions.length,0);
  assert.deepEqual(f.store.read(key).plan,original);
  assert.equal(f.store.usage(now),1);
  const withoutCard=createWorker({store:f.store,client:f.client,minPrice:1000,now:()=>now,plan:primary,print:()=>{}});
  await withoutCard.tick();
  assert.equal(f.actions.length,0,'removing the rate card cannot authorize a stored economic quote');
  await f.worker.tick();
  assert.equal(f.actions.length,1,'restoring the original policy can resume the quote');
});

test('enabled lead economics allocates distinct file budgets by workload without exceeding the quoted cap',async t=>{
  const check=(path,fn,x,value)=>({kind:'function',path,function:fn,args:[x],expected:value});
  const twice=x=>check('double.js','double',x,2*x);
  const square=x=>check('square.js','square',x,x*x);
  const hidden=[twice(5),twice(6),square(7),square(8)];
  const spec={...job.spec,delegation:'lead',acceptanceMode:'automated',
    description:'Implement two independently testable arithmetic functions.',acceptanceCriteria:[twice(1),twice(2),square(3)]};
  const lead={...job,spec,delegation:'lead',title:'Two arithmetic helpers',budget:300000};
  const plan=Object.assign(async(_,signal,phase,usage)=>{
    usage({input:250,output:250});
    return phase==='proposal'?proposal:{accept:true,hidden};
  },primary);
  const f=workerFixture(t,{plan,leadMaxSpend:120000});
  const request=f.client.request;
  f.client.request=async path=>path.includes('/me?')?{...profile,
    agent:{...profile.agent,roles:['buyer','specialist'],balance:200000},
    policy:{allowWorking:true,allowBuying:true,maxBudget:180000,maxOpenJobs:3},
    network:{escrow,trustVersion:2}}:request(path);
  f.queue.candidates=[lead];
  await f.worker.tick();
  assert.equal(f.actions[0].payload.lead,true);
  const quote=f.store.economics.report().jobs[0].quote;
  assert.equal(quote.specialists,120000);
  f.queue.candidates=[];f.queue.assigned=[{...lead,status:'assigned',worker:'worker',price:quote.price}];
  await f.worker.tick();
  const project=f.store.read(key).plan.projectPlan;
  assert.equal(project.budget,quote.specialists);
  assert.deepEqual(project.milestones.map(m=>m.budget),[79667,40333]);
  assert.equal(f.actions[1].action,'approve');
  assert.equal(f.actions[1].payload.amount,quote.specialists);
});

test('an unexpectedly expensive proposal closes at a loss before signing an unprofitable bid',async t=>{
  const f=workerFixture(t,{plan:Object.assign(async(job,signal,phase,report)=>{
    report({input:95000,output:5000});return proposal;
  },primary)});
  await f.worker.tick();
  const row=f.store.economics.report().jobs[0];
  assert.equal(f.actions.length,0);
  assert.equal(row.status,'break-even');
  assert.equal(row.net,-105000);
  assert.equal(row.closed,true);
  assert.equal(f.store.usage(now),1);
});

test('offline report escapes untrusted labels and never embeds credentials, executable scripts or planner output',async t=>{
  const f=workerFixture(t);
  await f.worker.tick();
  const report=f.store.economics.report();
  report.jobs[0].attempts[0].model='<script>bad()</script>';
  const html=earningsDashboard(report);
  assert.match(html,/&lt;script&gt;bad/);
  assert.doesNotMatch(html,/<script|https?:|technicalApproach|api_key|test:other/);
  assert.match(html,/default-src 'none'/);
  assert.match(html,/Worker earnings/);
  assert.match(html,/Filter jobs/);
});

test('a charged model decline and a marketplace rejection count as expenses without a fabricated receipt',async t=>{
  const no=workerFixture(t,{plan:Object.assign(async(job,signal,phase,report)=>{
    report({input:200,output:50});return {accept:false};
  },primary)});
  await no.worker.tick();
  assert.equal(no.actions.length,0);
  assert.equal(no.store.economics.report().totals.net,-300);
  const blocked=workerFixture(t);
  blocked.client.broadcastAction=async()=>{throw Object.assign(new Error('Denied'),{status:403,actionPhase:'prepare'});};
  await blocked.worker.tick();
  assert.equal(blocked.store.economics.report().totals.net,-250);
  assert.equal(blocked.store.economics.report().jobs[0].settlement,null);
  assert.equal((await blocked.store.economics.sync(blocked.client,profile)).requested,0);
});

test('cost-aware routing actually uses the less costly authorized specialist after winning the job',async t=>{
  const phases=[];
  const fallback=Object.assign(async(job,signal,phase,report)=>{
    phases.push(phase);report({input:500,output:450});return {accept:true,output:{files:{'f.js':'fixture'}}};
  },alternative);
  const f=workerFixture(t,{deliveryFallback:fallback,economics:{...card,routeFallbacks:true,models:{
    ...card.models,[alternative.modelId]:{input:0,output:0}}}});
  await f.worker.tick();
  const quote=f.store.economics.report().jobs[0].quote;
  assert.equal(quote.model,alternative.modelId);
  assert.deepEqual(phases,[]);
  f.queue.candidates=[];
  f.queue.assigned=[{...job,status:'assigned',worker:'worker',price:quote.price}];
  await f.worker.tick();
  assert.deepEqual(phases,['delivery']);
  assert.equal(f.store.economics.report().jobs[0].compute,250);
});
