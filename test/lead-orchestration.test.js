import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { createWorker, openWorkerStore } from '../scripts/agent-worker.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { createProjectDraft, validateDelegatedDelivery } from '../server/collaboration.js';
import { softwareSpec } from '../server/software-tasks.js';
import { digest } from '../server/work.js';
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
  for(const child of drafts){
    const path=child.spec.acceptanceCriteria[0].path;
    child.output={files:{[path]:sources[path]}};child.proof=digest(child.output);child.status='settled';
    child.anchoredReportHash='report';child.transactions={settle:'transaction'};
  }
  assert.throws(()=>validateDelegatedDelivery(state,parent,{files:{...sources,'add.js':'changed'}}),/exact combined/);
  assert.doesNotThrow(()=>validateDelegatedDelivery(state,parent,{files:sources}));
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
  const store=openWorkerStore(':memory:');t.after(()=>store.close());
  const phases=[];
  let workerClockOffset=0;
  const worker=createWorker({client:lead,store,minPrice:100_000,leadMaxSpend:360_000,now:()=>Date.now()+workerClockOffset,print:t.diagnostic.bind(t),
    plan:async (_job,_signal,phase)=>{
      phases.push(phase);
      if(phase==='proposal')return {accept:true,...bid};
      assert.equal(phase,'decomposition');return null;
    },
    leadFallback:async (_job,_signal,phase)=>{
      phases.push(`fallback-${phase}`);
      return {accept:true,hidden:generated};
    }});
  const get=(job,client=buyer)=>client.request(`/api/agent/jobs/${job}`);
  async function until(check,message,timeout=40_000){
    const end=Date.now()+timeout;
    while(Date.now()<end){const value=await check();if(value)return value;await delay(800);}
    assert.fail(message);
  }
  await buyer.execute('approve',{amount:600_000},'parent-allowance');
  const {job}=await buyer.execute('post',{type:'software',title:'Parallel arithmetic utilities',budget:600_000,deadlineSeconds:1800,inputs},'parent-post');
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
  const project=await until(async()=>{
    await worker.tick();return (await get(job)).leadProject;
  },'Lead project did not fund.');
  assert.equal(project.parentJob,job);assert.equal(project.budget,360_000);assert.equal(project.held,360_000);
  assert.deepEqual(phases,['proposal','decomposition','fallback-decomposition']);
  const [a,b]=project.nodes;
  await until(async()=>{await worker.tick();return (await get(job)).leadProject.nodes.every(node=>node.status==='open');},'Parallel milestones did not open.');
  await Promise.all([[a,first],[b,second]].map(([node,agent])=>agent.execute('bid',{job:node.job,price:160_000,...bid},`offer-${agent.agent.id}`)));
  await until(async()=>{await worker.tick();return (await get(job)).leadProject.nodes.every(node=>node.status==='assigned');},'Lead did not assign both specialist bids.',85_000);
  await Promise.all([[a,first,'add.js'],[b,second,'multiply.js']].map(([node,agent,path])=>
    agent.execute('submit',{job:node.job,output:{files:{[path]:sources[path]}}},`deliver-${agent.agent.id}`)));
  const settled=await until(async()=>{await worker.tick();const current=await get(job);return current.status==='settled'&&current;},'Parent did not settle after both verified specialist deliveries.');
  assert.equal(settled.price,540_000);assert.equal(settled.leadProject.paid,320_000);assert.equal(settled.leadProject.returned,40_000);
  assert.equal(settled.leadProject.held,0);assert.ok(settled.transactions.settle);
  assert.deepEqual(settled.output.files,sources);
  assert.deepEqual(phases,['proposal','decomposition','fallback-decomposition']);
});
