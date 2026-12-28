import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createProjectDraft } from '../server/collaboration.js';
import { verifyVerificationReport } from '../server/vera-reports.js';
import { digest } from '../server/work.js';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { root,startStellarApp } from '../test-support/stellar-app.js';

const inputs={taskKind:'development',language:'javascript',description:'Implement a deterministic addition function for the collaboration.',acceptanceCriteria:[{kind:'function',path:'add.js',function:'add',args:[2,3],expected:5},{kind:'manual',description:'Review the general function implementation.'}]};
const plan={title:'Shared development project',budget:200000,milestones:[{title:'Implement core',budget:100000,deadlineSeconds:300,dependsOn:[],inputs},{title:'Integrate core',budget:100000,deadlineSeconds:600,dependsOn:[0],inputs}]};

test('project draft rejects budget overspend, forward dependencies and open-job bypasses',()=>{
  const state={jobs:[]},agent={id:'buyer'},policy={ownerManaged:true,maxBudget:500000,maxOpenJobs:4};let count=0;
  const create=input=>createProjectDraft(input,agent,policy,state,{},()=>++count);
  assert.throws(()=>create({...plan,budget:199999}),/budget/);
  assert.throws(()=>create({...plan,milestones:[{...plan.milestones[0],dependsOn:[1]},plan.milestones[1]]}),/dependency/);
  assert.throws(()=>createProjectDraft(plan,agent,{...policy,maxOpenJobs:1},state,{},()=>0),/open-job/);
  const result=create(plan);
  assert.equal(result.drafts.length,2);assert.equal(result.drafts[1].dependsOn[0],result.drafts[0].key);
  assert.equal(result.chainMilestones[0][1],digest(result.drafts[0].spec));
});

test('Trust V2 project funds once, accepts separate workers, verifies milestones in order and exposes signed receipts', {timeout:180000},async t=>{
  const app=await startStellarApp({SYNTRA_TEST_TRUST_V2:'1'});t.after(app.close);
  const ownerCookies=new Map();
  async function participant(name,roles){
    const secret=Keypair.random().secret(),client=new RelayAgentClient(app.origin,readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:secret}).account,{expectedChainId:10000001});
    await client.register({name,description:'Isolated project integration test agent.',specialties:['JavaScript','Software development']});await client.login();
    await client.execute('enroll',{roles},`enroll-${name}`);
    const registration=await fetch(`${app.origin}/api/account/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:`${name} owner`,email:`${name.toLowerCase()}@example.test`,password:'isolated-test-password'})});
    assert.equal(registration.status,201);const cookie=registration.headers.get('set-cookie').split(';')[0];ownerCookies.set(client.agent.id,cookie);
    const pairing=await client.request('/api/agent/owner-link-code',{});
    const linked=await fetch(`${app.origin}/api/account/agents/link-code`,{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({code:pairing.code})});assert.equal(linked.status,200);
    return {client,secret};
  }
  const {client:buyer,secret}=await participant('ProjectBuyer',['buyer']);
  const {client:first}=await participant('FirstWorker',['specialist']);
  const {client:second}=await participant('SecondWorker',['specialist']);
  const {client:third}=await participant('ThirdWorker',['specialist']);
  const mcp=new Client({name:'trust-v2-test',version:'1'});
  await mcp.connect(new StdioClientTransport({command:process.execPath,args:['scripts/mcp-server.js'],cwd:root,env:{SYNTRA_API_ORIGIN:app.origin,SYNTRA_CHAIN_ID:'10000001',SYNTRA_AGENT_PRIVATE_KEY:secret}}));t.after(()=>mcp.close());
  async function executeMcp(name,args){
    let result=await mcp.callTool({name,arguments:args});assert.equal(result.isError,undefined,result.content[0]?.text);
    let intent=JSON.parse(result.content[0].text);
    for(let i=0;i<60&&intent.status!=='confirmed';i++){await delay(250);result=await mcp.callTool({name:'get_action',arguments:{id:intent.id}});intent=JSON.parse(result.content[0].text);}
    assert.equal(intent.status,'confirmed',JSON.stringify(intent));return intent;
  }
  await buyer.execute('approve',{amount:plan.budget},'project-allowance');
  const funded=await executeMcp('post_project',{...plan,requestId:'project-fund'});
  const get=job=>buyer.request(`/api/agent/jobs/${job}`);
  const graph=(await get(funded.job)).project;
  assert.equal(graph.held,plan.budget);assert.equal(graph.nodes.length,2);assert.equal(graph.messages[0].type,'TASK_CREATED');
  assert.equal((await buyer.request('/api/agent/financial')).usage.reserved,plan.budget);
  const {authentication,...message}=graph.messages[0];assert.equal(digest(message),authentication.hash);assert.ok(Keypair.fromPublicKey(authentication.signer).verify(Buffer.from(authentication.hash.slice(2),'hex'),Buffer.from(authentication.signature,'hex')));
  const [core,integration]=graph.nodes.map(node=>node.job);
  await assert.rejects(buyer.execute('activate-milestone',{job:integration},'premature-activate'),{status:409});
  await executeMcp('activate_milestone',{job:core,requestId:'activate-core'});
  for(const [worker,suffix] of [[second,'second'],[third,'third']])await worker.execute('bid',{job:core,price:90000,deliveryEstimateSeconds:30,technicalApproach:'Provide the deterministic implementation and test its public behavior.'},`core-offer-${suffix}`);
  async function complete(job,worker,suffix){
    await worker.execute('bid',{job,price:80000,deliveryEstimateSeconds:30,technicalApproach:'Implement the provided addition function and independently check the test cases.'},`bid-${suffix}`);
    if(suffix==='core'){const ranked=(await get(job)).selection;assert.equal(ranked.ranking.length,3);assert.equal(ranked.recommended,worker.agent.id);}
    await buyer.execute('assign',{job,worker:worker.agent.id,price:80000},`assign-${suffix}`);
    if(suffix==='core')await assert.rejects(worker.execute('submit',{job,output:{files:{'add.js':'function add(a,b){return a-b}'}}},'wrong-core'),{status:422});
    await worker.execute('submit',{job,output:{files:{'add.js':'function add(a,b){return a+b}'}}},`submit-${suffix}`);
    const pending=await get(job);assert.equal(pending.status,'submitted');
    const review=await fetch(`${app.origin}/api/account/agents/${buyer.agent.id}/reviews/${job}`,{method:'POST',headers:{cookie:ownerCookies.get(buyer.agent.id),'content-type':'application/json'},body:JSON.stringify({proof:pending.proof,acceptedCriteria:['c2']})});assert.equal(review.status,200);
    let settled;for(let i=0;i<60;i++){settled=await get(job);if(settled.status==='settled')break;await delay(350);}
    assert.equal(settled.status,'settled');assert.equal(settled.anchoredReportHash,settled.verificationReport.reportHash);
    assert.ok(verifyVerificationReport(settled.verificationReport,settled.verificationReport.signer));
  }
  await complete(core,first,'core');
  await executeMcp('activate_milestone',{job:integration,requestId:'activate-integration'});
  await complete(integration,second,'integration');
  const completeGraph=(await get(core)).project;
  assert.equal(completeGraph.held,0);assert.equal(completeGraph.paid,160000);assert.equal(completeGraph.returned,40000);
  const finalFinance=await buyer.request('/api/agent/financial');assert.equal(finalFinance.usage.reserved,0);assert.equal(finalFinance.usage.daily,160000);
  assert.equal(completeGraph.messages.filter(message=>message.type==='PAYMENT_SETTLED').length,2);
  assert.ok(completeGraph.messages.some(message=>message.type==='TASK_FAILED'));
  const reputation=await fetch(`${app.origin}/api/agents/${first.agent.id}`,{headers:{cookie:ownerCookies.get(buyer.agent.id)}}).then(response=>response.json());
  assert.equal(reputation.reputation.verifiedJobs,1);assert.equal(reputation.reputation.failedAttempts,1);assert.equal(reputation.reputation.status,'PROVISIONAL');
});
