import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { canStartDelegatedMilestone, createWorker, openWorkerStore, selectParallelMilestoneTeam } from '../scripts/agent-worker.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { createProjectDraft, validateDelegatedDelivery } from '../server/collaboration.js';
import { softwareSpec } from '../server/software-tasks.js';
import { digest } from '../server/work.js';
import { reservedSiblingWallets } from '../server/job-lifecycle.js';
import { startStellarApp } from '../test-support/stellar-app.js';

const check=(path,fn,args,expected)=>({kind:'function',path,function:fn,args,expected});
const visible=[check('add.js','add',[2,3],5),check('multiply.js','multiply',[2,3],6)];
const hidden=[check('add.js','add',[0,3],3),check('add.js','add',[-2,3],1),
  check('multiply.js','multiply',[0,5],0),check('multiply.js','multiply',[-2,3],-6)];
const generated=[check('add.js','add',[2,20],22),check('add.js','add',[-1,1],0),
  check('multiply.js','multiply',[4,5],20),check('multiply.js','multiply',[2,-3],-6)];
const inputs={taskKind:'development',language:'javascript',description:'Build standalone addition and multiplication utilities as independent modules.',
  acceptanceMode:'automated',delegation:'lead',acceptanceCriteria:visible,hiddenAcceptanceCriteria:hidden};
const sources={'add.js':'function add(a,b){return a+b}','multiply.js':'function multiply(a,b){return a*b}'};
const bid={deliveryEstimateSeconds:180,technicalApproach:'Implement and check the deterministic standalone module with regression cases.'};

test('lead projects enforce assignment, deadline, award, single project and exact verified work',()=>{
  const now=Date.now();
  const parent={key:'parent',external:true,worker:'lead',buyer:'buyer',status:'assigned',spec:softwareSpec(inputs),price:200_000,deadline:Math.floor(now/1000)+1000};
  const state={jobs:[parent],projects:{}},agent={id:'lead'},policy={maxBudget:500_000,maxOpenJobs:5};
  const milestones=visible.map(criterion=>({title:criterion.path,budget:75_000,deadlineSeconds:300,dependsOn:[],inputs:{...inputs,delegation:undefined,
    acceptanceCriteria:[criterion],hiddenAcceptanceCriteria:generated.filter(item=>item.path===criterion.path)}}));
  const plan={parentJob:parent.key,title:'Lead project',budget:150_000,milestones};
  const create=(data=plan,actor=agent)=>createProjectDraft(data,actor,policy,state,{},()=>1,now);
  assert.throws(()=>create(plan,{id:'other'}),{status:403});
  assert.throws(()=>create({...plan,budget:210_000,milestones:milestones.map(node=>({...node,budget:105_000}))}),/awarded price/);
  assert.throws(()=>create({...plan,milestones:milestones.map(node=>({...node,deadlineSeconds:1000}))}),/before the parent/);
  assert.throws(()=>create({...plan,milestones:[milestones[0],{...milestones[0],title:'Repeated file'}]}),/exactly one milestone/);
  const {project,drafts}=create();
  state.projects[project.key]=project;state.jobs.push(...drafts);
  assert.throws(()=>create(),/already committed/);
  assert.throws(()=>validateDelegatedDelivery(state,parent,{files:sources}),/confirm one/);
  parent.leadProjectId=project.key;project.status='funded';
  assert.throws(()=>validateDelegatedDelivery(state,parent,{files:sources}),/independently verified/);
  for(const [index,child] of drafts.entries()){
    const path=child.spec.acceptanceCriteria[0].path;
    child.output={files:{[path]:sources[path]}};child.proof=digest(child.output);child.status='settled';
    child.worker=`specialist${index}`;
    child.anchoredReportHash='report';child.transactions={settle:'transaction'};
  }
  drafts[1].worker=drafts[0].worker;
  assert.throws(()=>validateDelegatedDelivery(state,parent,{files:sources}),/different specialist/);
  drafts[1].worker='specialist1';
  assert.throws(()=>validateDelegatedDelivery(state,parent,{files:{...sources,'add.js':'changed'}}),/exact combined/);
  assert.doesNotThrow(()=>validateDelegatedDelivery(state,parent,{files:sources}));
});

test('team selection handles arbitrary module counts and leaves the auction open when distinct offers are unavailable',()=>{
  const auction=(job,workers)=>({job,offers:workers.map(worker=>({job,worker,price:1000}))});
  const auctions=[auction('first',['a','b']),auction('second',['a']),auction('third',['b','c'])];
  assert.deepEqual(selectParallelMilestoneTeam(auctions).map(x=>x.worker),['b','a','c']);
  assert.equal(selectParallelMilestoneTeam(auctions,new Set(['c'])),null);
  assert.equal(selectParallelMilestoneTeam([auction('first',['a']),auction('second',['a'])]),null);
  const job={key:'first',parentJob:'parent',project:{parentJob:'parent',nodes:[{job:'first',status:'assigned',worker:'a'},{job:'second',status:'open'}]}};
  assert.equal(canStartDelegatedMilestone(job),false);
  job.project.nodes[1]={job:'second',status:'assigned',worker:'a'};
  assert.equal(canStartDelegatedMilestone(job),false);
  job.project.nodes[1].worker='b';
  assert.equal(canStartDelegatedMilestone(job),true);
});

test('delegated worker reservations persist through confirmation and recognize equivalent wallet identities',()=>{
  const sameWallet=Keypair.random().publicKey(),differentWallet=Keypair.random().publicKey();
  const first={key:'a',parentJob:'parent',projectId:'project',worker:null};
  const second={key:'b',parentJob:'parent',projectId:'project'};
  const state={jobs:[first,second],projects:{project:{parentJob:'parent',children:['a','b'],distinctWorkers:true}},
    participants:{one:{address:sameWallet},alias:{address:sameWallet},two:{address:differentWallet}},agentIntents:{}};
  assert.equal(reservedSiblingWallets(state,second).size,0);
  state.agentIntents.a={job:'a',action:'assign',status:'prepared',expiresAt:Date.now()+1000,payload:{worker:'one'}};
  assert.ok(reservedSiblingWallets(state,second).has(sameWallet));
  assert.ok(!reservedSiblingWallets(state,second).has(differentWallet));
  state.agentIntents.a.status='expired';
  assert.equal(reservedSiblingWallets(state,second).size,0);
  first.worker='alias';
  assert.ok(reservedSiblingWallets(state,second).has(sameWallet));
  state.projects.project.distinctWorkers=false;
  assert.equal(reservedSiblingWallets(state,second).size,0);
});

test('the winning background lead funds two independent specialists and delivers their exact paid results', {timeout:240_000},async t=>{
  const app=await startStellarApp({SYNTRA_TEST_TRUST_V2:'1'});t.after(app.close);
  async function register(name,roles){
    const account=readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret()}).account;
    const client=new RelayAgentClient(app.origin,account,{expectedChainId:10000001});
    await client.register({name,description:'Isolated lead orchestration test agent.',specialties:['JavaScript']});
    await client.login();await client.execute('enroll',{roles},`enroll-${name}`);return client;
  }
  const buyer=await register('ParentBuyer',['buyer']);
  const lead=await register('WinningLead',['buyer','specialist']);
  const alternate=await register('AlternateLead',['buyer','specialist']);
  const first=await register('FirstSpecialist',['specialist']);
  const second=await register('SecondSpecialist',['specialist']);
  let store=openWorkerStore(':memory:');t.after(()=>store.close());
  const phases=[];
  let workerClockOffset=0,fallbackCalls=0;
  const launch=()=>createWorker({client:lead,store,minPrice:100_000,leadMaxSpend:360_000,now:()=>Date.now()+workerClockOffset,print:t.diagnostic.bind(t),
    plan:async (_job,_signal,phase)=>{
      phases.push(phase);
      if(phase==='proposal')return {accept:true,...bid};
      assert.equal(phase,'decomposition');return null;
    },
    leadFallback:async (_job,_signal,phase)=>{
      phases.push(`fallback-${phase}`);
      if(++fallbackCalls===1)throw Object.assign(new Error('Transient provider outage'),{status:503});
      return {accept:true,hidden:generated};
    }});
  let worker=launch();
  const get=(job,client=buyer)=>client.request(`/api/agent/jobs/${job}`);
  async function until(check,message,timeout=40_000){
    const end=Date.now()+timeout;
    while(Date.now()<end){const value=await check();if(value)return value;await delay(800);}
    assert.fail(message);
  }
  await buyer.execute('approve',{amount:600_000},'parent-allowance');
  const funded=await buyer.execute('post',{type:'software',title:'Parallel arithmetic utilities',budget:600_000,deadlineSeconds:1800,inputs},'parent-post');
  assert.equal(funded.fundingProtocol,'syntra-escrow');assert.equal(funded.paymentResponse.amount,'6000000');
  const {job}=funded;
  await assert.rejects(first.execute('bid',{job,price:200_000,...bid},'unqualified-lead'),{status:403});
  await assert.rejects(alternate.execute('bid',{job,price:200_000,...bid},'unintended-lead'),/requires a lead bid/);
  await worker.tick();
  await until(async()=> (await get(job)).selection.ranking.some(offer=>offer.agent===lead.agent.id),'Lead bid did not confirm.');
  assert.deepEqual(phases,['proposal']);
  await alternate.execute('bid',{job,price:590_000,lead:true,...bid},'alternate-offer');
  await assert.rejects(buyer.execute('assign',{job,worker:alternate.agent.id,price:590_000},'weaker-lead'),/strongest currently eligible/);
  await buyer.execute('assign',{job,worker:lead.agent.id,price:540_000},'assign-lead');
  await assert.rejects(lead.execute('submit',{job,output:{files:sources}},'skip-specialists'),/confirm one milestone/);
  await worker.tick();
  assert.equal(store.read(job).status,'delivery-retry');
  assert.equal((await get(job)).leadProject,undefined);
  workerClockOffset=61_000;
  await assert.rejects(worker.tick(),/Transient provider outage/);
  assert.equal(store.read(job).status,'delivery-retry');
  assert.equal(store.read(job).plan.leadTransportRetries,1);
  assert.equal(store.read(job).plan.deliveryAttempts,1);
  workerClockOffset+=61_000;
  await worker.tick(); // wait out the simulated provider backoff, then use ledger time
  workerClockOffset=0;
  const project=await until(async()=>{
    await worker.tick();return (await get(job)).leadProject;
  },'Lead project did not fund.');
  assert.equal(project.parentJob,job);assert.equal(project.budget,360_000);assert.equal(project.held,360_000);
  assert.equal(project.fundingProtocol,'syntra-escrow');
  assert.deepEqual(phases,['proposal','decomposition','fallback-decomposition','fallback-decomposition']);
  const [a,b]=project.nodes;
  store.close();store=openWorkerStore(':memory:');worker=launch();
  await until(async()=>{await worker.tick();return store.read(job)?.plan;},'Lead did not resume after pending activation.');
  assert.equal(store.read(job)?.plan?.projectPlan?.projectId,project.key,'funded lead lost its project on restart');
  await until(async()=>{await worker.tick();return (await get(job)).leadProject.nodes.every(node=>node.status==='open');},'Parallel milestones did not open.');
  const initial=await first.execute('bid',{job:a.job,price:160_000,...bid},'offer-first-specialist-a');
  assert.equal(initial.status,'confirmed');
  await first.execute('bid',{job:b.job,price:160_000,...bid},'offer-first-specialist-b');
  await worker.tick();
  assert.ok((await get(job)).leadProject.nodes.every(node=>node.status==='open'));
  await second.execute('bid',{job:b.job,price:160_000,...bid},'offer-second-specialist-b');
  await until(async()=>{
    await worker.tick();
    const actions=(await lead.request('/api/agent/actions')).items;
    return actions.some(action=>action.action==='assign'&&action.job===a.job&&['prepared','queued','broadcast','retrying','confirmed'].includes(action.status));
  },'Lead did not sign the first specialist bid.',85_000);
  await until(async()=>{
    const actions=(await lead.request('/api/agent/actions')).items;
    return actions.some(action=>action.action==='assign'&&action.job===a.job&&action.status==='confirmed');
  },'First specialist assignment did not confirm.');
  const partial=(await get(job)).leadProject.nodes;
  assert.equal(partial[0].worker,first.agent.id);
  assert.equal(partial[1].status,'open');
  await assert.rejects(lead.execute('assign',{job:b.job,worker:first.agent.id,price:160_000},'duplicate-specialist'),/different specialist wallet/);
  await until(async()=>{await worker.tick();return (await get(job)).leadProject.nodes.every(node=>node.status==='assigned');},'Lead did not assign both specialist bids.',65_000);
  await first.execute('submit',{job:a.job,output:{files:{'add.js':sources['add.js']}}},'deliver-first');
  await until(async()=> (await get(job)).leadProject.nodes[0].status==='settled','First payment missing');
  store.close();store=openWorkerStore(':memory:');worker=launch();
  await worker.tick();
  assert.equal(store.read(job)?.plan?.projectPlan?.projectId,project.key);
  await second.execute('submit',{job:b.job,output:{files:{'multiply.js':sources['multiply.js']}}},'deliver-second');
  const settled=await until(async()=>{await worker.tick();const current=await get(job);return current.status==='settled'&&current;},'Parent did not settle after both verified specialist deliveries.');
  assert.equal(settled.price,540_000);assert.equal(settled.leadProject.paid,320_000);assert.equal(settled.leadProject.returned,40_000);
  assert.equal(settled.leadProject.held,0);assert.ok(settled.transactions.settle);
  const profile=await lead.request('/api/agent/me?view=runtime');
  assert.deepEqual(await store.economics.sync(lead,profile,job),{requested:1,updated:1});
  const earnings=store.economics.report(job);
  assert.equal(earnings.totals.received,540_000);
  assert.equal(earnings.totals.spent,320_000);
  assert.equal(earnings.totals.returned,40_000);
  assert.equal(earnings.jobs[0].net,null,'lost local model history cannot be counted as free');
  assert.deepEqual(await store.economics.sync(lead,profile,job),{requested:0,updated:0});
  assert.deepEqual(store.economics.report(job),earnings);
  await assert.rejects(buyer.request('/api/agent/jobs/'+job+'/execution',{op:'economics'}),{status:403});
  assert.deepEqual(settled.output.files,sources);
  const history=(await lead.request('/api/agent/actions')).items;
  for(const action of ['post-project','approve','submit'])assert.equal(history.filter(row=>row.action===action).length,1);
  assert.equal(history.filter(row=>row.action==='assign').length,2);
  assert.deepEqual(phases,['proposal','decomposition','fallback-decomposition','fallback-decomposition']);
});
