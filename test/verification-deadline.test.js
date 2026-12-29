import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createExternalMarket } from '../server/external-market.js';
import { createFinancialGuard } from '../server/financial-guard.js';
import { createMarket } from '../server/market.js';
import { openStore } from '../server/storage.js';
import { softwareSpec } from '../server/software-tasks.js';
import { digest } from '../server/work.js';
import { Keypair } from '@stellar/stellar-sdk';

const key = '0x' + 'a'.repeat(64);
const transaction = '0x' + 'b'.repeat(64);

function fixture(external) {
  const store = openStore(null);
  const buyer = {id:'atlas',address:'buyer-wallet'};
  const worker = {id:'cipher',address:'worker-wallet'};
  const spec = external ? softwareSpec({
    taskKind:'documentation',language:'javascript',description:'Write the usage instructions for the example.',
    acceptanceCriteria:[{kind:'contains',path:'README.md',value:'Usage'},{kind:'manual',description:'Confirm the usage instructions are clear.'}],
  }) : {records:[]};
  const output = external ? {files:{'README.md':'Usage instructions'}} : [];
  const job = {external,key,buyer:buyer.id,worker:worker.id,status:'submitted',type:external?'software':'dedupe',
    budget:10_000,price:5_000,deadline:Math.floor(Date.now()/1000)-120,title:'Deadline test',spec,output,
    proof:digest(output),timeline:[],transactions:{}};
  store.state.jobs.push(job);
  store.state.participants = {[buyer.id]:buyer,[worker.id]:worker};
  const registry = {requireOwner:async(user,id)=>assert.equal(user.agent,id)};
  const calls = [];
  const onchain = {status:3,buyer:buyer.address,worker:worker.address,budget:job.budget,price:job.price,
    deadline:job.deadline,proof:job.proof,specHash:digest(spec)};
  const chain = {
    config:{stellar:true,local:false,autorun:false},
    accounts:{vera:{keypair:Keypair.random()}},
    balance:async()=>0,balanceAddress:async()=>0,
    job:async()=>onchain,
    escrow:async(_key,_actor,action)=>{
      calls.push(action);
      onchain.status = action==='settle'?4:5;
      return {tx:transaction,block:15};
    },
  };
  const market = createMarket(chain,store,{});
  const engine = createExternalMarket(chain,store,market,registry,{take:async()=>{}},createFinancialGuard(store,registry));
  return {buyer,chain,onchain,job,market,engine,calls,store};
}

test('bundled Vera settles verified Stellar work after the delivery deadline',async()=>{
  const f = fixture(false);
  await f.market.step();
  await f.market.step();
  assert.deepEqual(f.calls,['settle']);
  assert.equal(f.job.status,'settled');
  assert.equal(f.store.state.events.filter(event=>event.type==='settled').length,1);
});

test('an authoritative submitted state prevents a timeout refund even when the local job still looks assigned',async t=>{
  for (const external of [false,true]) {
    const f = fixture(external);
    t.after(()=>f.engine.stop());
    f.job.status='assigned';
    if (external) await f.engine.pump();
    else await assert.rejects(f.market.step(),/submitted/i);
    assert.deepEqual(f.calls,[]);
    assert.equal(f.job.status,'assigned');
  }
});

test('bundled Vera recovers a confirmed timely submission from its journal before settling',async()=>{
  const f = fixture(false);
  f.job.status='assigned';
  delete f.job.output;
  delete f.job.proof;
  f.store.state.operations[`${key}:submit`] = {hash:transaction};
  f.chain.receiptFor = async()=>({status:'success',transactionHash:transaction,blockNumber:13});
  await f.market.step();
  await f.market.step();
  assert.deepEqual(f.calls,['settle']);
  assert.deepEqual(f.store.state.events.map(event=>event.type),['submitted','settled']);
  assert.equal(f.job.transactions.submit,transaction);
});

test('a failing automated check does not act as a Vera rejection',async t=>{
  const f = fixture(true);
  t.after(()=>f.engine.stop());
  f.job.output={files:{'README.md':'Incomplete'}};
  f.job.proof=f.onchain.proof=digest(f.job.output);
  await f.engine.review({agent:f.buyer.id},f.buyer.id,key,{proof:f.job.proof,acceptedCriteria:['c2']});
  await f.engine.pump();
  assert.equal(f.job.verification.passed,false);
  assert.equal(f.job.status,'submitted');
  assert.deepEqual(f.calls,[]);
});

test('missing manual review leaves escrow held, then exact late approval permits settlement',async t=>{
  const f = fixture(true);
  t.after(()=>f.engine.stop());
  await f.engine.pump();
  assert.deepEqual(f.calls,[]);
  assert.equal(f.job.status,'submitted');
  const owner = {agent:f.buyer.id};
  await assert.rejects(f.engine.review(owner,f.buyer.id,key,{proof:digest('different'),acceptedCriteria:['c2']}),{status:422});
  await f.engine.review(owner,f.buyer.id,key,{proof:f.job.proof,acceptedCriteria:['c2']});
  await f.engine.pump();
  await f.engine.pump();
  assert.deepEqual(f.calls,['settle']);
  assert.equal(f.job.status,'settled');
});

test('idle human review avoids repeated RPC reads and resumes promptly on owner approval',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(true);t.after(()=>f.engine.stop());
  let reads=0;f.chain.job=async()=>{reads++;return f.onchain;};
  await f.engine.pump();assert.equal(reads,1);
  for(let i=0;i<10;i++){now+=1000;await f.engine.pump();}
  assert.equal(reads,1);assert.equal(f.job.status,'submitted');
  await f.engine.review({agent:f.buyer.id},f.buyer.id,key,{proof:f.job.proof,acceptedCriteria:['c2']});
  await f.engine.pump();assert.deepEqual(f.calls,['settle']);assert.equal(f.job.status,'settled');
});

test('automated Trust V2 software settles with a signed final report and no human review when hidden checks pass',async t=>{
  const functionCheck=(args,expected)=>({kind:'function',path:'add.js',function:'add',args,expected});
  const spec=softwareSpec({taskKind:'development',language:'javascript',description:'Implement a deterministic standalone addition function.',acceptanceMode:'automated',
    acceptanceCriteria:[functionCheck([1,1],2)],hiddenAcceptanceCriteria:[functionCheck([9,11],20),functionCheck([-4,8],4)]});
  for(const [source,passes] of [['function add(){return 2}',false],['function add(a,b){return a+b}',true]]){
    const f=fixture(true);t.after(()=>f.engine.stop());
    Object.assign(f.job,{spec,reportRequired:true,output:{files:{'add.js':source}}});
    f.job.proof=f.onchain.proof=digest(f.job.output);
    Object.assign(f.onchain,{specHash:digest(spec),reportRequired:true,reviewDeadline:Math.floor(Date.now()/1000)+120,refundVotes:0,payVotes:0});
    f.chain.supportsTrustV2=true;
    f.chain.deployment={trustVersion:2,escrow:'test-escrow'};
    f.chain.escrow=async(_key,_actor,action,args)=>{
      f.calls.push(action);
      assert.equal(action,'settleWithReport');
      assert.deepEqual(args,[key,f.job.proof,f.job.verificationReport.reportHash]);
      f.onchain.status=4;f.onchain.reportHash=args[2];
      return {tx:transaction,block:15};
    };
    await f.engine.pump();
    assert.equal(f.job.status,passes?'settled':'submitted');
    assert.equal(f.job.verificationReport.report.status,passes?'PASSED':'FAILED');
    assert.deepEqual(f.calls,passes?['settleWithReport']:[]);
    assert.equal(f.job.verificationReport.report.reviewHash,null);
    if(passes)assert.equal(f.job.anchoredReportHash,f.job.verificationReport.reportHash);
  }
});

test('both Vera flows project a journaled rejection once, including before the delivery cutoff',async t=>{
  for (const external of [true,false]) {
    const f = fixture(external);
    t.after(()=>f.engine.stop());
    f.job.deadline=f.onchain.deadline=Math.floor(Date.now()/1000)+60;
    f.onchain.status=5;
    f.store.state.operations[`${key}:${external?'external:':''}reject`] = {hash:transaction};
    f.chain.receiptFor = async()=>({status:'success',transactionHash:transaction,blockNumber:17});
    const tick=external?()=>f.engine.pump():()=>f.market.step();
    await tick();
    await tick();
    assert.equal(f.job.status,'refunded');
    assert.equal(f.job.transactions.refund,transaction);
    assert.equal(f.store.state.events.filter(event=>event.type==='refunded').length,1);
    assert.deepEqual(f.calls,[]);
  }
});

test('expired review enters dispute and holds escrow until a confirmed panel receipt arrives',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  for (const external of [true,false]) {
    const f=fixture(external);
    t.after(()=>f.engine.stop());
    f.onchain.reviewDeadline=Math.floor(Date.now()/1000)-10;
    f.chain.ledgerTime=async()=>f.onchain.reviewDeadline;
    let confirmedReceipt=null;
    f.chain.disputeReceipt=async()=>confirmedReceipt;
    f.chain.escrow=async(_key,_actor,action)=>{
      f.calls.push(action);
      assert.equal(action,'openDispute');
      f.onchain.status=6;
      return {tx:transaction,block:15};
    };
    const tick=external?()=>f.engine.pump():()=>f.market.step();
    await tick();
    assert.equal(f.job.status,'disputed');
    assert.deepEqual(f.calls,['openDispute']);
    assert.equal(f.job.transactions.refund,undefined);
    if(external)await assert.rejects(f.engine.review({agent:f.buyer.id},f.buyer.id,key,
      {proof:f.job.proof,acceptedCriteria:['c2']}),{status:409});
    f.onchain.status=4;
    f.onchain.resolutionLedger=21;
    if(external){now+=30001;await tick();}
    else await assert.rejects(tick(),/confirmed/i);
    assert.equal(f.job.status,'disputed');
    confirmedReceipt={status:'success',transactionHash:transaction,blockNumber:21};
    if(external)now+=30001;
    await tick();
    assert.equal(f.job.status,'settled');
    assert.equal(f.job.transactions.settle,transaction);
  }
});

test('hidden acceptance criteria stay out of worker inputs and public detail',async()=>{
  const f = fixture(true);
  f.job.spec = softwareSpec({
    taskKind:'documentation',language:'javascript',description:'Write the usage instructions for the example.',
    acceptanceCriteria:[{kind:'contains',path:'README.md',value:'Usage'},{kind:'manual',description:'Confirm the usage instructions are clear.'}],
    hiddenAcceptanceCriteria:[{kind:'not-contains',path:'README.md',value:'TODO'}]
  });
  f.onchain.specHash = digest(f.job.spec);
  const input = f.engine.workInput({id:f.job.worker},key);
  assert.equal(input.spec.hiddenAcceptanceCriteria,undefined);
  assert.equal(input.spec.acceptanceCriteria.length,2);
  const detail = f.market.detail(key,false);
  assert.equal(detail.spec.hiddenAcceptanceCriteria,undefined);
  assert.equal(detail.hiddenCriteriaCount,1);
  const workerView = f.market.detail(key,true);
  assert.equal(workerView.hiddenAcceptanceCriteria,undefined);
  assert.ok(Object.hasOwn(workerView.spec,'sourceFiles'));
  const buyerView = f.market.detail(key,true,true);
  assert.equal(buyerView.hiddenAcceptanceCriteria.length,1);
});

test('a confirmed partial panel award accounts for the actual payout and refund once',async t=>{
  const f=fixture(true);t.after(()=>f.engine.stop());
  f.job.status='disputed';f.onchain.status=4;f.onchain.resolutionLedger=31;
  f.onchain.partialResolution={workerAmount:2000,buyerAmount:3000,reasonHash:digest('reason')};
  f.chain.disputeReceipt=async()=>({status:'success',transactionHash:transaction,blockNumber:31});
  await f.engine.pump();await f.engine.pump();
  assert.equal(f.job.status,'settled');assert.equal(f.job.arbitrated,true);
  const events=f.store.state.events.filter(event=>event.type==='settled');assert.equal(events.length,1);
  assert.equal(events[0].amount,2000);assert.equal(events[0].buyerRefund,3000);
  const finance=createFinancialGuard(f.store,{policy:async()=>({})});
  assert.equal(finance.report(f.buyer.id).usage.daily,2000);assert.equal(finance.report(f.buyer.id).usage.reserved,0);
});
