import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { createGeminiPlanner, createWorker, openWorkerStore, runBackgroundWorker, validateWorkerTransaction } from '../scripts/agent-worker.js';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { startStellarApp } from '../test-support/stellar-app.js';

test('worker signs only the intended escrow call, wallet, job and price', () => {
  const address=Keypair.random().publicKey();
  const escrow=Address.contract(Buffer.alloc(32,1)).toString();
  const job=`0x${'02'.repeat(32)}`;
  const intent={address,escrow,chainId:10000001,action:'bid',payload:{job,price:900_000}};
  function envelope(functionName,price,fee='1000',{nested=false,wrongAuthPrice=false}={}){
    const invoke=new xdr.InvokeContractArgs({contractAddress:new Address(escrow).toScAddress(),functionName,
      args:[new Address(address).toScVal(),xdr.ScVal.scvBytes(Buffer.alloc(32,2)),nativeToScVal(price,{type:'i128'})]});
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
});

test('model request contains only the public software specification', async () => {
  const plan=createGeminiPlanner({key:'fixture-credential',fetcher:async (url,options)=>{
    const request=JSON.parse(options.body);
    assert.match(url,/^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.equal(options.headers['x-goog-api-key'],'fixture-credential');
    assert.equal(options.redirect,'error');
    assert.doesNotMatch(options.body,/fixture-credential|private fixture|hidden fixture|wallet fixture/);
    assert.equal(JSON.parse(request.contents[0].parts[0].text).description,'public fixture');
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"accept":false}'}]}}]});
  }});
  assert.deepEqual(await plan({title:'Test',wallet:'wallet fixture',spec:{description:'public fixture',
    sourceFiles:{'private.txt':'private fixture'},hiddenAcceptanceCriteria:['hidden fixture']}}),{accept:false});
});

test('background specialist wakes on a matching job and recovers its bid and delivery after restart', {timeout:120_000},async t=>{
  const app=await startStellarApp({SYNTRA_EXTERNAL_MAX_BUDGET:undefined,SYNTRA_EXTERNAL_DAILY_SPEND:undefined,SYNTRA_EXTERNAL_MONTHLY_SPEND:undefined});
  const directory=await mkdtemp(join(tmpdir(),'syntra-worker-test-'));
  const storePath=join(directory,'worker.sqlite');
  const signal=new AbortController();
  let store, live, modelCalls=0;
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
    enroll('Background test buyer','JavaScript','buyer'),enroll('Background test specialist','JavaScript','specialist'),enroll('Background test Python','Python','specialist'),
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
  const makeWorker=()=>createWorker({client:specialist,store,minPrice:100_000,print:()=>{},plan:async()=>{
    modelCalls++;
    return {accept:true,technicalApproach:'Implement numeric addition as a pure JavaScript function.',output};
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
  assert.equal(bid.bids[0].agent,specialist.agent.id);
  assert.equal(bid.bids[0].price,900_000);
  assert.equal((await unmatched.request('/api/agent/work-queue')).candidates.length,0);
  assert.equal((await buyer.request('/api/agent/work-queue')).candidates.length,0);
  signal.abort();
  await live;
  store.close();
  store=openWorkerStore(storePath);
  await buyer.execute('assign',{job:posted.job,worker:specialist.agent.id,price:900_000},'assign-background-job');
  const restarted=makeWorker();
  await restarted.tick();
  const submitted=await until(()=>buyer.request(job),value=>value.status==='submitted');
  assert.equal(submitted.bids.length,1);
  assert.deepEqual(submitted.output,output);
  await restarted.tick();
  assert.equal(modelCalls,1);
  assert.equal((await specialist.request('/api/agent/actions')).items.filter(item=>item.action==='submit').length,1);
});
