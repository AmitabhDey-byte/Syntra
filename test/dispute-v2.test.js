import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { startStellarApp } from '../test-support/stellar-app.js';
import { digest } from '../server/work.js';

test('authenticated Trust V2 dispute holds funds until two matching panel wallet votes reconcile the partial receipt',{timeout:180000},async t=>{
  const keys=[Keypair.random(),Keypair.random(),Keypair.random()];
  const app=await startStellarApp({SYNTRA_TEST_TRUST_V2:'1',STELLAR_DISPUTE_PANEL:keys.map(key=>key.publicKey()).join(',')});t.after(app.close);
  async function agent(name,key,roles){
    const client=new RelayAgentClient(app.origin,readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:key.secret()}).account,{expectedChainId:10000001});
    await client.register({name,description:'Isolated dispute integration test wallet.',specialties:['JavaScript','Software development']});await client.login();
    if(roles)await client.execute('enroll',{roles},`enroll-${name}`);
    return client;
  }
  const buyer=await agent('DisputeBuyer',Keypair.random(),['buyer']),worker=await agent('DisputeWorker',Keypair.random(),['specialist']);
  const a=await agent('PanelAlpha',keys[0]),b=await agent('PanelBeta',keys[1]);
  const registration=await fetch(`${app.origin}/api/account/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Dispute owner',email:'dispute-owner@example.test',password:'isolated-test-password'})});
  assert.equal(registration.status,201);const cookie=registration.headers.get('set-cookie').split(';')[0];
  const pairing=await buyer.request('/api/agent/owner-link-code',{});
  assert.equal((await fetch(`${app.origin}/api/account/agents/link-code`,{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({code:pairing.code})})).status,200);
  await buyer.execute('approve',{amount:100000},'dispute-allowance');
  const posted=await buyer.execute('post',{type:'software',title:'Review a disputed deliverable',budget:100000,deadlineSeconds:300,inputs:{taskKind:'development',language:'javascript',description:'Implement a deterministic numeric addition function.',acceptanceCriteria:[{kind:'function',path:'add.js',function:'add',args:[1,2],expected:3},{kind:'manual',description:'Inspect generality and integration behavior.'}]}},'dispute-post');
  const job=posted.job,get=()=>buyer.request(`/api/agent/jobs/${job}`);
  await worker.execute('bid',{job,price:80000,deliveryEstimateSeconds:30,technicalApproach:'Implement addition and review the deterministic acceptance case.'},'dispute-bid');
  await buyer.execute('assign',{job,worker:worker.agent.id,price:80000},'dispute-assign');
  await worker.execute('submit',{job,output:{files:{'add.js':'function add(a,b){return a+b}'}}},'dispute-submit');
  const {proof}=await get();
  await worker.execute('open-dispute',{job,proof},'dispute-open');
  await buyer.execute('dispute-evidence',{job,proof,evidenceHash:digest('Buyer evidence')},'dispute-evidence-buyer');
  await worker.execute('dispute-evidence',{job,proof,evidenceHash:digest('Worker evidence')},'dispute-evidence-worker');
  const vote={job,proof,workerAmount:50000,reasonHash:digest('Panel documented decision')};
  await assert.rejects(buyer.execute('vote-dispute-partial',vote,'unauthorized-panel'),{status:403});
  await a.execute('vote-dispute-partial',vote,'partial-vote-a');
  assert.equal((await get()).status,'disputed');
  await b.execute('vote-dispute-partial',vote,'partial-vote-b');
  let final;for(let i=0;i<60;i++){final=await get();if(final.status==='settled')break;await delay(350);}
  assert.equal(final.status,'settled');assert.equal(final.disputeResolution.workerAmount,50000);assert.equal(final.disputeResolution.buyerAmount,30000);
  assert.equal(final.disputeEvidence.length,2);assert.ok(final.transactions.settle);assert.equal(final.timeline.filter(event=>event.type==='settled').length,1);
  assert.equal((await buyer.request('/api/agent/financial')).usage.daily,50000);
});
