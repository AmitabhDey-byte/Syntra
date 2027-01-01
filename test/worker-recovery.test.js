import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createIdentityStore } from '../server/identity.js';
import { digest } from '../server/work.js';
import { createRelayPrime } from '../server/prime.js';
import { openWorkerStore, createWorker } from '../scripts/agent-worker.js';

const key=digest('job');
const address='worker-wallet';
const worker={id:'worker',address};
const start=Date.now();
const deadline=Math.floor(start/1000)+3600;
const offer={agent:'worker',tx:digest('bid'),price:8000,technicalApproach:'Implement a pure parsing function.',deliveryEstimateSeconds:75};
const profile={agent:{...worker,roles:['specialist']},policy:{allowWorking:true},executionVersion:1,
  network:{network:'stellar:testnet',escrow:'escrow',chainId:10000001}};
const job={key,status:'assigned',type:'software',external:true,worker:'worker',buyer:'buyer',budget:10000,price:8000,deadline,hasSourceFiles:false,
  spec:{acceptanceCriteria:[],hiddenAcceptanceCriteria:['PRIVATE TEST']},bids:[offer,{...offer,price:9000,tx:digest('prior')}],
  transactions:{assign:digest('award')}};

async function fixture(t) {
  const {createWorkerExecution}=await import('../server/worker-execution.js');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const identity=await createIdentityStore(db);
  await identity.query('INSERT INTO @registered_agents VALUES(?,?,?,?,?,?,?)','worker',address,'name',address,'fixture','[]',start);
  const assigned=structuredClone(job);
  const state={jobs:[assigned],participants:{worker,buyer:{address:'buyer-wallet'}},agentIntents:{
    bid:{job:key,action:'bid',status:'confirmed',agent:worker.id,address,hash:offer.tx,requestId:'worker-bid-'+key.slice(2),payload:{...offer}},
    assignment:{job:key,action:'assign',status:'confirmed',agent:'buyer',address:'buyer-wallet',hash:job.transactions.assign,
      payload:{price:job.price,worker:worker.id,bidTransaction:offer.tx}}
  }};
  let time=start;
  const escrow={status:2,price:job.price,budget:job.budget,buyer:'buyer-wallet',worker:address,deadline,specHash:digest(job.spec)};
  const chain={job:async()=>escrow,deployment:{escrow:'escrow'},config:{chainId:10000001},participant:async()=>({specialist:true,external:true})};
  const policy={allowWorking:true,paused:false};
  const options={identity,store:{state,flush:async()=>{}},registry:{policy:async()=>policy},chain,now:()=>time};
  const launch=()=>createWorkerExecution(options);
  const runtime=launch();
  const call=body=>runtime.handle(worker,key,body);
  return {call,assigned,escrow,state,chain,launch,policy,identity,advance:ms=>time+=ms};
}
const claim={op:'claim',phase:'delivery',maxCalls:2};
test('a standalone assignment can claim delivery when Stellar uses a zero project ID', async t => {
  const { call, escrow, assigned } = await fixture(t);
  escrow.project = `0x${'0'.repeat(64)}`;
  assert.equal((await call({ op: 'recover' })).assignment, job.transactions.assign);
  assert.equal((await call(claim)).granted, true);
  escrow.project = digest('other project');
  await assert.rejects(call({ op: 'recover' }), { status: 409 });
  assigned.projectId = escrow.project;
  assert.equal((await call({ op: 'recover' })).assignment, job.transactions.assign);
});

test('recovery binds the current escrow, wallet, latest signed offer and assignment, without revealing hidden tests',async t=>{
  const {call,state,escrow,assigned,policy,launch}=await fixture(t);
  const recover=()=>call({op:'recover'});
  const match=await recover();
  assert.equal(match.bidTransaction,offer.tx);
  assert.equal(match.price,8000);
  assert.equal(match.assignment,job.transactions.assign);
  assert.doesNotMatch(JSON.stringify(match),/PRIVATE TEST/);
  await assert.rejects(launch().handle({...worker,address:'wrong'},key,{op:'recover'}),{status:403});
  for(const [field,wrong] of Object.entries({status:3,worker:'wrong',price:7999,budget:8000,deadline:deadline-1,specHash:key,buyer:'wrong'})){
    const saved=escrow[field];escrow[field]=wrong;
    await assert.rejects(recover(),{status:409});escrow[field]=saved;
  }
  policy.paused=true;await assert.rejects(recover(),{status:403});policy.paused=false;
  state.agentIntents.bid.status='queued';await assert.rejects(recover(),{status:409});
  state.agentIntents.bid.status='confirmed';
  assigned.bids.push({...offer,price:7000,tx:digest('amended')});
  await assert.rejects(recover(),{status:409});
});

test('two devices race for one claim, crash during generation, and retain attempts and daily quota after restart',async t=>{
  const {call,advance,launch}=await fixture(t);
  const results=await Promise.all([call(claim),launch().handle(worker,key,claim)]);
  const first=results.find(x=>x.granted);
  assert.equal(results.filter(x=>x.granted).length,1);
  assert.equal(results.find(x=>!x.granted).reason,'busy');
  advance(300001);
  const second=await launch().handle(worker,key,claim);
  assert.equal(second.attempt,2);
  await assert.rejects(call({op:'finish',id:first.id,outcome:'staged',hash:key}),{status:409});
  const finish={op:'finish',id:second.id,outcome:'retry'};
  assert.deepEqual(await call(finish),await call(finish));
  assert.equal((await call({...claim,maxCalls:100})).granted,false);
  advance(86400001);
  await assert.rejects(call(claim),{status:409});
});

test('Prime identifies stalled assignments but a missing worker alone never triggers a financial action',async t=>{
  let pumps=0;
  const store={state:{seq:1,jobs:[{...job,assignedAt:start-600000}],events:[]}};
  const market={snapshot:()=>({network:{},stats:{}}),rankings:()=>({}),inspectFinancialEvidence:async()=>[]};
  const engine={summary:()=>({staleActions:[]}),pump:()=>{pumps++;}};
  const prime=createRelayPrime(market,engine,store,{}, {n8n:{cap:1}});
  t.after(()=>prime.stop());
  const report=await prime.report();
  assert.ok(report.incidents.some(incident=>incident.kind==='assignment-stalled'&&incident.job===key));
  assert.equal(pumps,0);
  assert.equal(store.state.jobs[0].worker,worker.id);
});

const output={files:{'parse.js':'function parse(x){return x}'}};

async function device(t){
  const f=await fixture(t);
  const actions=[],logs=[];
  let generated=0,submitted=0;
  const store=openWorkerStore(':memory:');t.after(()=>store.close());
  const client={account:{address},token:'fixture',expires:start+600000,
    async request(path,body){
      if(path==='/api/agent/me?view=runtime')return {...profile,policy:f.policy};
      if(path==='/api/agent/work-queue?view=compact')return {assigned:[f.assigned],candidates:[],commitments:1};
      if(path==='/api/agent/actions?view=summary')return {items:actions};
      if(path.endsWith('/execution'))return f.call(body);
      if(path.endsWith('/work-input'))return {spec:{acceptanceCriteria:[]}};
      if(path.endsWith(key))return f.assigned;
      assert.fail(path);
    },
    async broadcastAction(action,payload,requestId){
      assert.equal(action,'submit');assert.deepEqual(payload.output,output);
      submitted++;actions.push({action,job:key,status:'queued',requestId});return {status:'queued'};
    }};
  const launch=(options={})=>createWorker({client,store,jobId:key,minPrice:5000,now:()=>start,print:message=>logs.push(message),
    plan:async input=>{generated++;assert.equal(input.proposal.price,8000);return {accept:true,output};},
    validate:async (_,answer)=>answer.output,...options});
  return {...f,launch,client,store,actions,logs,count:()=>({generated,submitted})};
}

test('durable acknowledgement retries after a lost response without regenerating or submitting twice',async t=>{
  const f=await device(t);
  const request=f.client.request;
  let interrupted=true;
  f.client.request=async(path,body)=>{
    const value=await request(path,body);
    if(body?.op==='finish'&&interrupted){interrupted=false;throw new Error('connection lost');}
    return value;
  };
  await assert.rejects(f.launch().tick(),/connection lost/);
  assert.deepEqual(f.store.read(key).plan.output,output);
  assert.equal(f.store.pending().length,1);
  assert.deepEqual(f.count(),{generated:1,submitted:0});
  await f.launch().tick();await f.launch().tick();
  assert.equal(f.store.pending().length,0);
  assert.deepEqual(f.count(),{generated:1,submitted:1});
  assert.doesNotMatch(JSON.stringify(f.store.events()),/parse.js|PRIVATE TEST|function parse/);
});

test('a prepared worker submission resumes its exact artifact and skips the provider',async t=>{
  const f=await device(t);
  const requestId='worker-submit-'+key.slice(2);
  const prepared={job:key,action:'submit',status:'prepared',agent:worker.id,address,requestId,payload:{proof:digest(output),output}};
  f.state.agentIntents.submit=prepared;f.actions.push(prepared);
  await f.launch().tick();
  assert.deepEqual(f.count(),{generated:0,submitted:1});
  f.state.agentIntents.submit.payload.proof=digest('changed');
  await assert.rejects(f.call({op:'recover'}),{status:409});
});

test('a paused policy, unrelated IDE bid, private input or lower offer never enables background recovery',async t=>{
  const f=await device(t);
  f.policy.paused=true;await f.launch().tick();f.policy.paused=false;
  await f.launch({jobId:undefined}).tick();
  await f.launch({minPrice:9000}).tick();
  f.assigned.spec.sourceFiles={'private.js':'private'};await f.launch().tick();
  assert.equal(f.store.read(key),undefined);
  assert.deepEqual(f.count(),{generated:0,submitted:0});
  assert.ok(f.logs.some(message=>message.includes('--job')));
});

test('database interruption before a call fails closed and recovery remains available',async t=>{
  const f=await device(t);
  const query=f.identity.query;
  f.identity.query=(sql,...args)=>{
    if(sql.startsWith('INSERT INTO @worker_execution'))throw new Error('storage offline');
    return query(sql,...args);
  };
  await assert.rejects(f.launch().tick(),/storage offline/);
  assert.equal(f.store.usage(),0);
  assert.deepEqual(f.count(),{generated:0,submitted:0});
  f.identity.query=query;
  await f.launch().tick();
  assert.deepEqual(f.count(),{generated:1,submitted:1});
});

test('provider failures during delivery consume at most two calls across fresh devices',async t=>{
  const f=await device(t);
  let failures=0;
  for(let i=0;i<3;i++){
    const store=openWorkerStore(':memory:');t.after(()=>store.close());
    const instance=f.launch({store,plan:async()=>{failures++;throw new Error('model offline');}});
    if(i<2)await assert.rejects(instance.tick(),/model offline/);
    else await instance.tick();
    f.advance(61000);
  }
  assert.equal(failures,2);
  assert.equal(f.count().submitted,0);
  assert.match(f.logs.join(' '),/attempts exhausted/i);
});

test('a declined proposal never restarts on a different machine and no private model text reaches the server',async t=>{
  const {assigned,state,launch,identity}=await fixture(t);
  assigned.status='open';assigned.worker=null;assigned.bids=[];assigned.spec.language='javascript';
  state.participants.worker={...worker,registered:true,roles:['specialist']};
  const agent={...worker,specialties:['JavaScript']};
  const call=body=>launch().handle(agent,key,body);
  const body={op:'claim',phase:'proposal',maxCalls:3};
  await assert.rejects(launch().handle(worker,key,body),{status:409});
  const first=await call(body);
  assert.ok(first.granted);
  await call({op:'finish',id:first.id,outcome:'declined',payload:'PRIVATE MODEL TEXT'});
  assert.equal((await call(body)).reason,'declined');
  assert.doesNotMatch(JSON.stringify(await identity.query('SELECT calls FROM @worker_execution')),/PRIVATE/);
});

test('lost response during signing reuses exact saved bytes after SQLite restart and rejects a changed transaction',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'syntra-retry-'));
  const file=join(dir,'state.sqlite');
  let signs=0;
  const sign=async()=>{signs++;return 'signed-fixture';};
  const tx={network:'stellar:testnet',chainId:10000001,xdr:'fixture',expiresAt:Date.now()+90000};
  let store=openWorkerStore(file);
  assert.deepEqual(await Promise.all([store.signOnce('id',tx,sign),store.signOnce('id',tx,sign)]),['signed-fixture','signed-fixture']);
  store.close();
  store=openWorkerStore(file);t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  assert.equal(await store.signOnce('id',tx,sign),'signed-fixture');
  await assert.rejects(store.signOnce('id',{...tx,xdr:'changed'},sign),/changed bytes/);
  assert.equal(signs,1);
});

test('the shared daily cap survives lease replacement, restart and a larger new client limit',async t=>{
  const {call,launch,advance}=await fixture(t);
  const first=await call({...claim,maxCalls:1});
  assert.ok(first.granted);
  advance(850);
  await call({op:'finish',id:first.id,outcome:'retry'});
  const fresh=launch();
  await fresh.restore();
  assert.deepEqual(fresh.recent.get(key),{at:start+850,phase:'delivery',attempt:1,outcome:'retry',durationMs:850});
  assert.equal((await fresh.handle(worker,key,{...claim,maxCalls:100})).reason,'quota');
});

test('an abrupt local restart fences stale writes and does not reset either attempt',async t=>{
  const store=openWorkerStore(':memory:');t.after(()=>store.close());
  store.save(key,'planned',{price:8000});
  assert.ok(store.claim(key,3,start,'delivery',false,'first'));
  assert.equal(store.claim(key,3,start+299999,'delivery',false,'second'),false);
  assert.ok(store.claim(key,3,start+300000,'delivery',false,'second'));
  assert.throws(()=>store.save(key,'planned',{output},{id:'first'}),/replaced/);
  assert.equal(store.read(key).plan.deliveryAttempts,2);
  assert.equal(store.claim(key,3,start+601000,'delivery'),false);
  assert.equal(store.usage(start+601000),2);
});

test('an interrupted submission backs off across restarts and stops signing after three transport failures',async t=>{
  const f=await device(t);
  let time=start,requests=0;
  f.client.broadcastAction=async()=>{requests++;throw Object.assign(new Error('network outage'),{status:503});};
  for(let i=0;i<9;i++){
    try{await f.launch({now:()=>time}).tick();}
    catch(error){assert.equal(error.status,503);}
    time+=15000;
  }
  assert.equal(requests,3);
  assert.equal(f.count().generated,1);
  assert.ok(f.store.events().some(event=>event.event==='attention-signing'));
});

test('persistent proposal errors stop after two attempts and never generate a bid',async t=>{
  const store=openWorkerStore(':memory:');t.after(()=>store.close());
  const candidate={...job,status:'open',acceptsBids:true,worker:null,bids:[]};
  let current=start,calls=0;
  const client={token:'fixture',expires:current+600000,request:async path=>{
    if(path.includes('/me?'))return {...profile,executionVersion:undefined};
    if(path.includes('/work-queue'))return {assigned:[],candidates:[candidate],commitments:0};
    if(path.includes('/actions'))return {items:[]};
    return candidate;
  }};
  for(let i=0;i<5;i++){
    const w=createWorker({store,client,minPrice:1000,now:()=>current,print:()=>{},plan:async()=>{calls++;throw new Error('provider unavailable');}});
    if(i<2)await assert.rejects(w.tick(),/provider unavailable/);
    else await w.tick();
    current+=61000;
  }
  assert.equal(calls,2);assert.equal(store.read(key).status,'declined');
});

test('an authenticated trace correlates the offer, attempt, verification and payout without prompts or signed bytes',async t=>{
  const {call,assigned,state,launch,advance}=await fixture(t);
  const attempt=await call(claim);
  advance(950);
  await call({op:'finish',id:attempt.id,outcome:'staged',hash:digest(output)});
  assigned.status='settled';
  assigned.transactions.settle=digest('paid');
  state.veraReports=[{report:{jobId:key,phase:'settlement',status:'PASSED',timestamp:start+1000,private:'SECRET'},reportHash:digest('report')}];
  state.agentIntents.bid.raw='SECRET';
  const runtime=launch();
  const trace=await runtime.handle(worker,key,{op:'status'});
  assert.equal(trace.offer.transaction,offer.tx);
  assert.equal(trace.calls[0].durationMs,950);
  assert.equal(trace.transactions.settle,assigned.transactions.settle);
  assert.equal(trace.verification[0].status,'PASSED');
  assert.doesNotMatch(JSON.stringify(trace),/PRIVATE TEST|SECRET|parse.js|technicalApproach|executionId/);
  await assert.rejects(runtime.handle({...worker,address:'unrelated'},key,{op:'status'}),{status:403});
});

test('a recovered milestone graph rejects replacement funding, overlapping files and changed commitments',async()=>{
  const {matchesFundedPlan}=await import('../scripts/worker-recovery.js');
  const parent={...job,spec:{acceptanceCriteria:[{path:'a.js'},{path:'b.js'}]}};
  const nodes=['a','b'].map(file=>({job:digest(file),budget:3000,deadline:deadline-60}));
  const project={key:digest('project'),parentJob:key,buyer:worker.id,budget:6000,fundingTransaction:digest('fund'),nodes};
  const plan={parentJob:key,projectId:project.key,budget:6000,fundingTransaction:project.fundingTransaction,
    milestones:nodes.map((node,i)=>({...node,specificationHash:digest(i),paths:[i?'b.js':'a.js']}))};
  const matches=(p=project,expected=plan,cap=6000)=>matchesFundedPlan(p,expected,parent,worker.id,cap);
  assert.ok(matches());
  assert.equal(matches({...project,key:digest('other')}),false);
  assert.equal(matches({...project,fundingTransaction:digest('other')}),false);
  assert.equal(matches({...project,nodes:[...nodes].reverse()}),false);
  assert.equal(matches(project,plan,5999),false);
  const altered=structuredClone(plan);altered.milestones[0].paths=['b.js'];
  assert.equal(matches(project,altered),false);
});

test('transport exceptions during decomposition stay bounded across repeated runtime replacements',async t=>{
  const {assigned,escrow,state,policy,chain,launch,advance}=await fixture(t);
  assigned.spec.delegation='lead';escrow.specHash=digest(assigned.spec);
  state.participants.worker={...worker,roles:['buyer','specialist']};policy.allowBuying=true;
  chain.participant=async()=>({buyer:true,specialist:true,external:true});
  const submit=body=>launch().handle(worker,key,body);
  const request={...claim,phase:'decomposition',maxCalls:20};
  for(const expected of [1,1,1,2]){
    const call=await submit(request);assert.equal(call.attempt,expected);
    await submit({op:'finish',id:call.id,outcome:'transport'});
    advance(61000);
  }
  assert.equal((await submit(request)).reason,'attempts');
  assert.equal(state.jobs.length,1);
});

test('a second delivery can only replace an already staged artifact after a matching failed Vera preflight',async t=>{
  const {call,state,advance}=await fixture(t);
  const attempt=await call(claim);
  await call({op:'finish',id:attempt.id,outcome:'staged',hash:digest(output)});
  advance(61000);
  assert.equal((await call(claim)).reason,'staged');
  const report={jobId:key,artifactHash:digest('unrelated'),phase:'preflight',status:'FAILED'};
  state.veraReports=[{report}];
  assert.equal((await call(claim)).reason,'staged');
  report.artifactHash=digest(output);
  assert.equal((await call(claim)).attempt,2);
});
