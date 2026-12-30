import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { createGeminiPlanner, createWorker, openWorkerStore, runBackgroundWorker, validateWorkerTransaction, validateBuyerTransaction } from '../scripts/agent-worker.js';
import { createBuyer } from '../scripts/buyer-worker.js';
import { automaticSelection, buyerOptions } from '../server/buyer-selection.js';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { startStellarApp } from '../test-support/stellar-app.js';

test('worker signs only the intended escrow call, wallet, job and price', () => {
  const address=Keypair.random().publicKey();
  const escrow=Address.contract(Buffer.alloc(32,1)).toString();
  const job=`0x${'02'.repeat(32)}`;
  const intent={address,escrow,chainId:10000001,action:'bid',payload:{job,price:900_000}};
  const workerAddress=Keypair.random().publicKey();
  function envelope(functionName,price,fee='1000',{nested=false,wrongAuthPrice=false,specialist=workerAddress}={}){
    const invoke=new xdr.InvokeContractArgs({contractAddress:new Address(escrow).toScAddress(),functionName,
      args:[new Address(address).toScVal(),xdr.ScVal.scvBytes(Buffer.alloc(32,2)),...(functionName==='assign'?[new Address(specialist).toScVal()]:[]),nativeToScVal(price,{type:'i128'})]});
    const authInvoke=wrongAuthPrice?new xdr.InvokeContractArgs({contractAddress:invoke.contractAddress,functionName,
      args:[...invoke.args.slice(0,2),nativeToScVal(price+1n,{type:'i128'})]}):invoke;
    const fn=xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(authInvoke);
    const auth=new xdr.SorobanAuthorizationEntry({credentials:xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation:new xdr.SorobanAuthorizedInvocation({function:fn,subInvocations:nested?
        [new xdr.SorobanAuthorizedInvocation({function:fn,subInvocations:[]})]:[]})});
    const transaction=new TransactionBuilder(new Account(address,'1'),{fee,networkPassphrase:Networks.TESTNET})
      .addOperation(Operation.invokeHostFunction({func:xdr.HostFunction.hostFunctionTypeInvokeContract(invoke),auth:[auth]}))
      .setTimeout(90).build();
    return {network:'stellar:testnet',chainId:10000001,xdr:transaction.toXDR()};
  }
  assert.doesNotThrow(()=>validateWorkerTransaction(envelope('bid',900_000n),intent));
  assert.throws(()=>validateWorkerTransaction(envelope('bid',900_001n),intent),/differs/);
  assert.throws(()=>validateWorkerTransaction(envelope('assign',900_000n),intent),/differs/);
  assert.throws(()=>validateWorkerTransaction(envelope('bid',900_000n,'1000001'),intent),/differs/);
  assert.throws(()=>validateWorkerTransaction(envelope('bid',900_000n,'1000',{nested:true}),intent),/additional transaction authorization/);
  assert.throws(()=>validateWorkerTransaction(envelope('bid',900_000n,'1000',{wrongAuthPrice:true}),intent),/additional transaction authorization/);
  const assignment={...intent,action:'assign',payload:{...intent.payload,workerAddress}};
  assert.doesNotThrow(()=>validateBuyerTransaction(envelope('assign',900_000n),assignment));
  assert.throws(()=>validateBuyerTransaction(envelope('assign',900_000n,'1000',{specialist:address}),assignment),/differs/);
  assert.throws(()=>validateBuyerTransaction(envelope('bid',900_000n),assignment),/differs/);

});

test('proposal retries stay bounded across restarts without resetting the rolling model limit', async t => {
  const directory=await mkdtemp(join(tmpdir(),'syntra-proposal-limit-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'worker.sqlite');
  const started=Date.now();
  let store=openWorkerStore(file);
  try{
    assert.equal(store.claim('job',4,started),true);
    store.save('job','proposal-retry');
    assert.equal(store.claim('job',4,started+1_000),false);
    store.close();
    store=openWorkerStore(file);
    assert.equal(store.claim('job',4,started+61_000),true);
    store.save('job','proposal-retry');
    assert.equal(store.claim('job',4,started+86_400_000),false);
    assert.equal(store.claim('other',4,started+62_000),true);
  }finally{store.close();}
});

test('unsigned verifier rejection can repair a delivery once and carries only public feedback', async () => {
  const key=`0x${'02'.repeat(32)}`;
  const store=openWorkerStore(':memory:');
  try{
    let current=Date.now();
    const spec={sourceFiles:{},acceptanceCriteria:[{id:'c1',kind:'function',path:'sum.js',language:'javascript',function:'sum',args:[2,3],expected:5}]};
    const job={key,status:'assigned',worker:'worker',hasSourceFiles:false,price:500_000,deadline:Math.floor(current/1000)+600};
    const queue={assigned:[job],candidates:[],commitments:1};
    const feedback=[];
    const providers=[];
    let prepares=0;
    const client=new RelayAgentClient('https://syntra.example.test',{});
    client.token='fixture';
    client.expires=current+600_000;
    const responses={
      '/api/agent/me?view=runtime':{agent:{id:'worker',roles:['specialist']},policy:{allowWorking:true}},
      '/api/agent/work-queue?view=compact':queue,'/api/agent/actions?view=summary':{items:[]},
      [`/api/agent/jobs/${key}`]:job,[`/api/agent/jobs/${key}/work-input`]:{spec},
    };
    client.request=async (path,body)=>{
      if(path==='/api/agent/actions/prepare'){
        assert.equal(body.action,'submit');
        assert.equal(body.job,key);
        if(++prepares===1)throw Object.assign(new Error('422: Deliverable failed criteria: committed hidden checks.'),{status:422});
        return {action:body.action,requestId:body.requestId,status:'queued'};
      }
      assert.ok(Object.hasOwn(responses,path),`Unexpected request to ${path}`);
      return responses[path];
    };
    store.save(key,'planned',{price:job.price});
    const respond=provider=>async delivery=>{
      providers.push(provider);
      feedback.push(delivery.proposal.previousValidation);
      return {accept:true,output:{files:{'sum.js':'function sum(a,b){return a+b;}'}}};
    };
    const worker=createWorker({client,store,minPrice:100_000,now:()=>current,print:()=>{},plan:respond('primary'),deliveryFallback:respond('fallback')});
    await worker.tick();
    assert.equal(store.read(key).status,'delivery-retry');
    assert.equal(store.read(key).plan.output,undefined);
    current+=61_000;
    await worker.tick();
    assert.deepEqual(feedback,[undefined,'Committed hidden checks failed. Recheck edge cases against the public requirements.']);
    assert.deepEqual(providers,['primary','fallback']);
    assert.equal(prepares,2);
    assert.equal(store.read(key).plan.deliveryAttempts,2);
  }finally{store.close();}
});

test('model request contains only the public software specification', async () => {
  const plan=createGeminiPlanner({key:'fixture-credential',fetcher:async (url,options)=>{
    const request=JSON.parse(options.body);
    assert.match(url,/^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.equal(options.headers['x-goog-api-key'],'fixture-credential');
    assert.equal(options.redirect,'error');
    assert.doesNotMatch(options.body,/fixture-credential|private fixture|hidden fixture|wallet fixture/);
    assert.equal(JSON.parse(request.contents[0].parts[0].text).description,'public fixture');
    assert.equal(request.generationConfig.maxOutputTokens,1024);
    assert.match(request.systemInstruction.parts[0].text,/Do not generate source files/);
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"accept":false}'}]}}]});
  }});
  assert.deepEqual(await plan({title:'Test',wallet:'wallet fixture',spec:{description:'public fixture',
    sourceFiles:{'private.txt':'private fixture'},hiddenAcceptanceCriteria:['hidden fixture']}}),{accept:false});
});

test('a scoped worker only considers its parent job and delegated milestones', async () => {
  const store=openWorkerStore(':memory:');
  try{
    const parent=`0x${'01'.repeat(32)}`,child=`0x${'02'.repeat(32)}`,unrelated=`0x${'03'.repeat(32)}`;
    const deadline=Math.floor(Date.now()/1000)+1800;
    const candidate={key:child,parentJob:parent,type:'software',acceptsBids:true,hasSourceFiles:false,budget:200_000,deadline};
    const assigned={key:unrelated,status:'assigned',deadline};
    const queue={assigned:[assigned],candidates:[{...candidate,key:unrelated,parentJob:null},candidate],commitments:1};
    const actions=[];
    store.save(unrelated,'planned',{price:150_000,output:{files:{'other.js':'function other(){return true;}'}}});
    const client={token:'fixture',expires:Date.now()+600_000,request:async path=>{
      if(path==='/api/agent/me?view=runtime')return {agent:{id:'worker',roles:['specialist']},policy:{allowWorking:true}};
      if(path==='/api/agent/work-queue?view=compact')return queue;
      if(path==='/api/agent/actions?view=summary')return {items:[]};
      assert.equal(path,`/api/agent/jobs/${child}`);
      return {...candidate,spec:{acceptanceCriteria:[]}};
    },broadcastAction:async (action,payload)=>{
      actions.push({action,job:payload.job});return {status:'queued'};
    }};
    const worker=createWorker({client,store,jobId:parent,minPrice:100_000,print:()=>{},plan:async job=>{
      assert.equal(job.key,child);
      return {accept:true,technicalApproach:'Implement a verified isolated module.',deliveryEstimateSeconds:120};
    }});
    await worker.tick();
    assert.deepEqual(actions,[]);
    assert.equal(worker.handlesNotification({key:parent}),true);
    assert.equal(worker.handlesNotification({key:child}),true);
    assert.equal(worker.handlesNotification({key:unrelated}),false);
    queue.commitments=0;
    await worker.tick();
    assert.deepEqual(actions,[{action:'bid',job:child}]);
    assert.throws(()=>createWorker({jobId:'7'}),/full 0x-prefixed job key/);
  }finally{store.close();}
});

test('an unusable proposal gets one retry while an intentional decline is final', async () => {
  const store=openWorkerStore(':memory:');
  try{
    let now=Date.now();
    const base={type:'software',acceptsBids:true,hasSourceFiles:false,budget:200_000,deadline:Math.floor(now/1000)+1200};
    const recoverable={...base,key:`0x${'01'.repeat(32)}`},declined={...base,key:`0x${'02'.repeat(32)}`};
    const candidates=[recoverable,declined],attempts=[],bids=[];
    const client={token:'fixture',expires:now+600_000,request:async path=>{
      if(path==='/api/agent/me?view=runtime')return {agent:{roles:['specialist']},policy:{allowWorking:true}};
      if(path==='/api/agent/work-queue?view=compact')return {assigned:[],candidates,commitments:0};
      if(path==='/api/agent/actions?view=summary')return {items:[]};
      return {...candidates.find(item=>path.endsWith(item.key)),spec:{acceptanceCriteria:[]}};
    },broadcastAction:async (_action,payload)=>{bids.push(payload.job);return {status:'queued'};}};
    const worker=createWorker({client,store,minPrice:100_000,now:()=>now,print:()=>{},plan:async job=>{
      attempts.push(job.key);
      if(job.key===declined.key)return {accept:false};
      return attempts.filter(key=>key===job.key).length===1?null:
        {accept:true,technicalApproach:'Implement a verified standalone module.',deliveryEstimateSeconds:120};
    }});
    await worker.tick();
    assert.equal(store.read(recoverable.key).status,'proposal-retry');
    assert.equal(store.read(declined.key).status,'declined');
    await worker.tick();
    assert.deepEqual(bids,[]);
    now+=61_000;
    await worker.tick();
    assert.deepEqual(attempts,[recoverable.key,declined.key,recoverable.key]);
    assert.deepEqual(bids,[recoverable.key]);
  }finally{store.close();}
});

test('a specialist with one project commitment can bid on its sibling auction but not an unrelated job',async()=>{
  const store=openWorkerStore(':memory:');
  try{
    const now=Date.now(),base={type:'software',acceptsBids:true,hasSourceFiles:false,budget:200_000,deadline:Math.floor(now/1000)+1200};
    const sibling={...base,key:`0x${'01'.repeat(32)}`,projectId:'project'},other={...base,key:`0x${'02'.repeat(32)}`,projectId:'unrelated'};
    const bids=[],queue={assigned:[],candidates:[other,sibling],commitments:1,distinctBidProjects:['project']};
    const client={token:'fixture',expires:now+600_000,request:async path=>{
      if(path==='/api/agent/me?view=runtime')return {agent:{roles:['specialist']},policy:{allowWorking:true}};
      if(path==='/api/agent/work-queue?view=compact')return queue;
      if(path==='/api/agent/actions?view=summary')return {items:[]};
      assert.ok(path.endsWith(sibling.key));return {...sibling,spec:{acceptanceCriteria:[]}};
    },broadcastAction:async (_action,payload)=>{bids.push(payload.job);return {status:'queued'};}};
    const worker=createWorker({client,store,minPrice:100_000,now:()=>now,print:()=>{},plan:async()=>
      ({accept:true,technicalApproach:'Implement the independently verified module.',deliveryEstimateSeconds:120})});
    await worker.tick();
    assert.deepEqual(bids,[sibling.key]);
  }finally{store.close();}
});

test('graceful shutdown preserves an interrupted delivery attempt without restoring its model quota',async()=>{
  const store=openWorkerStore(':memory:');
  try{
    const key=`0x${'04'.repeat(32)}`,now=Date.now(),controller=new AbortController();
    const job={key,status:'assigned',worker:'specialist',price:100_000,deadline:Math.floor(now/1000)+1200,hasSourceFiles:false};
    const client={token:'fixture',expires:now+600_000,request:async path=>{
      if(path==='/api/agent/me?view=runtime')return {agent:{id:'specialist',roles:['specialist']},policy:{allowWorking:true}};
      if(path==='/api/agent/work-queue?view=compact')return {assigned:[job],candidates:[],commitments:1};
      if(path==='/api/agent/actions?view=summary')return {items:[]};
      if(path.endsWith('/work-input'))return {spec:{sourceFiles:{}}};
      return job;
    }};
    store.save(key,'planned',{price:job.price});
    const worker=createWorker({client,store,minPrice:100_000,maxModelCalls:1,now:()=>now,print:()=>{},plan:async()=>{
      controller.abort();throw new Error('Stopped while generating');
    }});
    await assert.rejects(worker.tick(controller.signal),/Stopped while generating/);
    const after=store.read(key);
    assert.equal(after.status,'delivery-retry');
    assert.equal(after.plan.deliveryAttempts,0);
    assert.equal(after.plan.deliveryInterruptions,1);
    assert.equal(store.claim(key,1,now+61_000,'delivery'),false);
  }finally{store.close();}
});

test('a scoped buyer assigns only the requested job using the server-ranked bid', async () => {
  const parent=`0x${'01'.repeat(32)}`,unrelated=`0x${'03'.repeat(32)}`;
  const price=150_000,bidTransaction='confirmed-bid';
  const candidate={job:parent,worker:'strongest-lead',price,budget:200_000,bidTransaction};
  const options={maxPrice:200_000,minBids:2,waitSeconds:60};
  const calls=[];
  const client={token:'fixture',expires:Date.now()+600_000,request:async path=>{
    if(path==='/api/agent/me?view=runtime')return {agent:{roles:['buyer']},policy:{allowBuying:true,maxBudget:200_000}};
    if(path==='/api/agent/actions?view=summary')return {items:[]};
    assert.equal(path,'/api/agent/buyer-queue?maxPrice=200000&minBids=2&waitSeconds=60');
    return {items:[{...candidate,job:unrelated},candidate],readyMilestones:[{job:unrelated,budget:100_000}]};
  },broadcastAction:async (action,payload)=>{
    calls.push({action,payload});return {status:'queued'};
  }};
  const buyer=createBuyer({client,options,jobId:parent,print:()=>{}});
  await buyer.tick();
  assert.deepEqual(calls,[{action:'assign',payload:{job:parent,worker:'strongest-lead',price,bidTransaction,automatic:options}}]);
  assert.throws(()=>createBuyer({jobId:'7'}),/full 0x-prefixed job key/);
});

test('proposal model budget reserves room for assignment and legacy staged artifacts survive migration',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'syntra-worker-migration-'));
  const file=join(directory,'legacy.sqlite');
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE jobs (key TEXT PRIMARY KEY,status TEXT NOT NULL,plan TEXT,updated INTEGER NOT NULL); CREATE TABLE model_calls (called INTEGER NOT NULL);');
  db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run('declined','declined',null,Date.now());
  const existing={price:900_000,technicalApproach:'A valid staged plan.',deliveryEstimateSeconds:120,output:{files:{'a.js':'function a() { return 1; }'}}};
  db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run('staged','planned',JSON.stringify(existing),Date.now());
  db.prepare('INSERT INTO model_calls VALUES(?)').run(Date.now());
  db.close();
  const store=openWorkerStore(file);
  try{
    assert.deepEqual(store.read('staged').plan,existing);
    assert.equal(store.read('declined').status,'proposal-retry');
    assert.equal(store.claim('declined',2),false);
    assert.equal(store.claim('declined',3),true);
    store.save('declined','planned',{price:1000,technicalApproach:'Implement a testable method.',deliveryEstimateSeconds:200});
    assert.equal(store.claim('other',3),false);
    assert.equal(store.claim('declined',3,Date.now(),'delivery'),true);
    assert.equal(store.read('declined').plan.deliveryAttempts,1);
    assert.equal(store.claim('another',3),false);
  }finally{store.close();}
});

test('background specialist wakes on a matching job and recovers its bid and delivery after restart', {timeout:180_000},async t=>{
  const app=await startStellarApp({SYNTRA_EXTERNAL_MAX_BUDGET:undefined,SYNTRA_EXTERNAL_DAILY_SPEND:undefined,SYNTRA_EXTERNAL_MONTHLY_SPEND:undefined});
  const directory=await mkdtemp(join(tmpdir(),'syntra-worker-test-'));
  const storePath=join(directory,'worker.sqlite');
  const signal=new AbortController();
  let store, live;
  const phases=[];
  t.after(async()=>{
    signal.abort();
    await live;
    store?.close();
    await app.close();
    await rm(directory,{recursive:true,force:true});
  });
  const account=()=>readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret()}).account;
  async function enroll(name,skill,role){
    const client=new RelayAgentClient(app.origin,account(),{expectedChainId:10000001});
    await client.register({name,description:'Isolated worker test profile.',specialties:[skill]});
    await client.login();
    await client.execute('enroll',{roles:[role]},'test-enroll');
    return client;
  }
  const [buyer,specialist,unmatched]=await Promise.all([
    enroll('Background test buyer','JavaScript','buyer'),enroll('Background test specialist','Software development','specialist'),enroll('Background test Python','Python','specialist'),
  ]);
  assert.equal((await fetch(`${app.origin}/api/agent/work-queue`)).status,401);
  assert.equal((await buyer.request('/api/agent/me')).policy.maxBudget,10_000_000);
  await assert.rejects(buyer.broadcastAction('approve',{amount:10_000_001},'above-new-cap'),{status:422});
  await buyer.execute('approve',{amount:1_000_000},'approve-worker-job');
  const owner=await fetch(`${app.origin}/api/account/register`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Worker test owner',email:'worker-test@example.test',password:'fixture-background-owner-password'})});
  assert.equal(owner.status,201);
  const cookie=owner.headers.get('set-cookie').split(';')[0];
  const {code}=await buyer.request('/api/agent/owner-link-code',{});
  const linked=await fetch(`${app.origin}/api/account/agents/link-code`,{method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({code})});
  assert.equal(linked.status,200);

  store=openWorkerStore(storePath);
  const output={files:{'sum.js':'function sum(a, b) { return a + b; }'},summary:'Add two numbers.'};
  let offset=0;
  const makeWorker=()=>createWorker({client:specialist,store,minPrice:100_000,now:()=>Date.now()+offset,print:()=>{},plan:async(job,signal,phase)=>{
    phases.push(phase);
    if(phase==='proposal'){
      assert.equal(job.status,'open');
      return {accept:true,technicalApproach:'Implement numeric addition as a pure JavaScript function.',deliveryEstimateSeconds:180};
    }
    assert.equal(job.status,'assigned');
    assert.equal(job.worker,specialist.agent.id);
    return {accept:true,output};
  }});
  live=runBackgroundWorker({client:specialist,worker:makeWorker(),signal:signal.signal,print:()=>{}});
  async function until(read,match){
    for(let i=0;i<85;i++){
      const result=await read();
      if(match(result))return result;
      await delay(300);
    }
    assert.fail('Expected market state was not reached.');
  }
  await until(()=>specialist.request('/api/agent/notifications/status'),value=>value.online);
  const posted=await buyer.execute('post',{type:'software',budget:1_000_000,title:'Implement integer addition',deadlineSeconds:900,
    inputs:{taskKind:'development',language:'javascript',description:'Provide a JavaScript function that adds two integers.',acceptanceCriteria:[
      {kind:'function',path:'sum.js',function:'sum',args:[2,3],expected:5},
      {kind:'manual',description:'Review that the function handles signed values.'},
    ]}},'post-background-job');
  const job=`/api/agent/jobs/${posted.job}`;
  const bid=await until(()=>buyer.request(job),value=>value.bids.length===1);
  const automatic={maxPrice:1_000_000,waitSeconds:60,minBids:1};
  const automaticPayload={job:posted.job,worker:specialist.agent.id,price:900_000,bidTransaction:bid.bids[0].tx,automatic};
  await assert.rejects(buyer.broadcastAction('assign',automaticPayload,'too-early-automatic'),{status:409});
  const query=new URLSearchParams(Object.entries(automatic).map(([k,v])=>[k,String(v)]));
  assert.deepEqual((await buyer.request(`/api/agent/buyer-queue?${query}`)).items,[]);
  assert.equal((await buyer.request('/api/agent/presence',{})).online,true);
  assert.equal((await fetch(`${app.origin}/api/agent/presence`,{method:'POST'})).status,401);
  assert.equal(bid.bids[0].agent,specialist.agent.id);
  assert.equal(bid.bids[0].price,900_000);
  assert.deepEqual(phases,['proposal']);
  assert.equal(store.read(posted.job).plan.output,undefined);
  assert.equal((await unmatched.request('/api/agent/work-queue')).candidates.length,0);
  assert.equal((await buyer.request('/api/agent/work-queue')).candidates.length,0);
  signal.abort();
  await live;
  store.close();
  store=openWorkerStore(storePath);
  let queue;
  for(let attempt=0;attempt<65;attempt++){
    queue=await buyer.request(`/api/agent/buyer-queue?${query}`);
    if(queue.items.length)break;
    await delay(1000);
  }
  assert.equal(queue.items.length,1);
  await assert.rejects(buyer.broadcastAction('assign',{...automaticPayload,automatic:{...automatic,maxPrice:899_999}},'over-cap-automatic'),{status:409});
  await assert.rejects(buyer.broadcastAction('assign',{...automaticPayload,bidTransaction:'stale'},'stale-automatic'),{status:409});
  const autoBuyer=createBuyer({client:buyer,options:automatic,print:()=>{}});
  await autoBuyer.tick();
  await until(()=>buyer.request(job),value=>value.status==='assigned');
  await autoBuyer.tick();
  assert.equal((await buyer.request('/api/agent/actions')).items.filter(item=>item.action==='assign').length,1);
  // Lose the device between bid and assignment. The wallet is still available.
  store.close();
  store=openWorkerStore(join(directory,'replacement.sqlite'));
  const execution=job+'/execution';
  await assert.rejects(unmatched.request(execution,{op:'recover'}),{status:403});
  await assert.rejects(buyer.request(execution,{op:'recover'}),{status:403});
  assert.equal((await fetch(app.origin+execution,{method:'POST',headers:{'content-type':'application/json'},body:'{"op":"recover"}'})).status,401);
  const originalSign=specialist.account.signTransaction;
  const originalRequest=specialist.request.bind(specialist);
  let signed=0,interrupted=true;
  specialist.account.signTransaction=async tx=>{signed++;return originalSign(tx);};
  specialist.request=async(path,...args)=>{
    if(interrupted&&path.endsWith('/submit')){
      interrupted=false;
      throw Object.assign(new Error('Simulated interruption after signing'),{status:503});
    }
    return originalRequest(path,...args);
  };
  await assert.rejects(makeWorker().tick(),/interruption after signing/);
  assert.equal(signed,1);
  assert.equal(store.read(posted.job)?.plan?.price,900_000,'missing worker checkpoint was silently skipped');
  assert.deepEqual(phases,['proposal','delivery']);
  store.close();
  store=openWorkerStore(join(directory,'replacement.sqlite'));
  offset=16_000;
  const restarted=makeWorker();
  await restarted.tick();
  assert.equal(signed,1,'resumed the original signature');
  const submitted=await until(()=>buyer.request(job),value=>value.status==='submitted');
  assert.equal(submitted.bids.length,1);
  assert.deepEqual(submitted.output,output);
  await restarted.tick();
  assert.deepEqual(phases,['proposal','delivery']);
  assert.equal((await specialist.request('/api/agent/actions')).items.filter(item=>item.action==='submit').length,1);
});


test('automatic selection waits for distinct valid offers and respects time, risk and buyer policy',()=>{
  const now=Date.now();
  const job={key:'job',type:'software',buyer:'buyer',budget:1000,status:'open',transactions:{post:'p'},bids:[
    {agent:'first',price:500,tx:'a'}, {agent:'second',price:600,tx:'b'}, {agent:'third',price:700,tx:'c',flags:['rapid-repeated-bids']}]};
  const participants=Object.fromEntries(['first','second','third'].map(id=>[id,{id,address:id+'-wallet'}]));
  const state={participants,events:[{job:'job',type:'posted',time:new Date(now-60_000).toISOString()}]};
  const ranking=job.bids.map(bid=>({agent:bid.agent,price:bid.price,transaction:bid.tx,deliveryEstimateSeconds:90,deadlineRisk:false}));
  const selection={ranking,secondsLeft:180};
  const policy={allowBuying:true,maxBudget:1000};
  const options=buyerOptions({maxPrice:1000});
  const choose=(overrides={})=>automaticSelection(state,job,overrides.selection??selection,overrides.policy??policy,overrides.options??options,overrides.now??now);
  assert.equal(choose().worker,'first');
  assert.equal(choose({now:now-1}),null);
  assert.equal(choose({options:{...options,minBids:3}}),null);
  assert.equal(choose({options:{...options,maxPrice:499}}),null);
  assert.equal(choose({policy:{...policy,paused:true}}),null);
  assert.equal(choose({policy:{...policy,maxBudget:999}}),null);
  assert.equal(choose({selection:{...selection,ranking:[{...ranking[0],deliveryEstimateSeconds:160},...ranking.slice(1)]}}).worker,'second');
  assert.equal(choose({selection:{...selection,secondsLeft:119}}),null);
  assert.throws(()=>buyerOptions({maxPrice:1000,waitSeconds:0}),{status:422});
});
