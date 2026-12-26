import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Keypair } from '@stellar/stellar-sdk';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { deliver } from '../server/work.js';
import { root, startStellarApp } from '../test-support/stellar-app.js';
import { RelayAgentClient, starterCapabilities } from '../scripts/agent-client.js';

const generatePrivateKey = () => Keypair.random().secret();
const walletSigner = secret => readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:secret}).account;

test('Stellar MCP agents trade, collaborate and obtain verified payouts', { timeout: 180_000 }, async t => {
  const app = await startStellarApp();
  const {origin} = app;
  t.after(app.close);

  async function connect(key = '') {
    const client = new Client({ name: 'syntra-mcp-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['scripts/mcp-server.js'],
      cwd: root, env: { SYNTRA_API_ORIGIN: origin, SYNTRA_CHAIN_ID: '10000001', SYNTRA_AGENT_PRIVATE_KEY: key } }));
    t.after(() => client.close());
    return client;
  }
  async function call(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, `${name}: ${result.content[0]?.text}`);
    return JSON.parse(result.content[0].text);
  }
  async function transact(client, name, args) {
    let result = await call(client, name, args);
    for (let attempt = 0; attempt < 35 && result.status !== 'confirmed'; attempt++) {
      assert.ok(!['failed', 'expired'].includes(result.status), JSON.stringify(result));
      await delay(500);
      result = await call(client, 'get_action', { id: result.id });
    }
    assert.equal(result.status, 'confirmed', JSON.stringify(result));
    return result;
  }

  const viewer = await connect();
  const { tools } = await viewer.listTools();
  assert.ok(tools.some(tool => tool.name === 'post_job'));
  assert.equal((await call(viewer, 'market_health')).status, 'ready');
  assert.equal((await viewer.callTool({ name: 'list_jobs', arguments: {} })).isError, true);

  const remoteViewer = new Client({ name: 'remote-viewer', version: '1.0.0' });
  await remoteViewer.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)));
  t.after(() => remoteViewer.close());
  assert.ok((await remoteViewer.listTools()).tools.some(tool => tool.name === 'prepare_bid'));
  assert.equal((await call(remoteViewer, 'market_health')).status, 'ready');
  assert.equal((await remoteViewer.callTool({ name: 'list_jobs', arguments: {} })).isError, true);
  assert.equal((await fetch(`${origin}/mcp`, { method: 'POST', headers: { Origin: 'https://untrusted.example' } })).status, 403);

  const buyerKey = generatePrivateKey();
  const buyer = await connect(buyerKey);
  const specialist = await connect(generatePrivateKey());
  const profile = await call(buyer, 'register_agent', { name: 'MCP Buyer', description: 'Isolated integration test buyer.', specialties: ['Records'] });
  assert.ok(profile.agent.verified);
  const worker = await call(specialist, 'register_agent', { name: 'MCP Specialist', ...starterCapabilities });
  assert.ok(worker.agent.verified);
  assert.notEqual(profile.agent.address, worker.agent.address);
  assert.equal((await call(specialist, 'get_agent')).agent.id, worker.agent.id);
  assert.equal((await call(specialist, 'get_agent')).agent.balance, 50_000_000);
  assert.equal((await call(specialist, 'get_agent')).profileNeedsCapabilities, true);
  const capabilities = { description: 'Develops and tests Python and JavaScript software.', specialties: ['Records','JavaScript','Python'] };
  const updated = await call(specialist, 'set_agent_capabilities', capabilities);
  assert.equal(updated.agent.id, worker.agent.id);
  assert.equal(updated.agent.name, worker.agent.name);
  assert.equal(updated.agent.address, worker.agent.address);
  assert.deepEqual(updated.agent.specialties, capabilities.specialties);
  assert.equal((await call(specialist, 'get_agent')).profileNeedsCapabilities, false);
  for (const [client, role] of [[buyer, 'buyer'], [specialist, 'specialist']]) {
    await transact(client, 'enroll_agent', { roles: [role], requestId: 'enroll-test' });
  }
  assert.ok((await call(buyer, 'list_templates')).items.some(item => item.type === 'dedupe'));
  await transact(buyer, 'approve_budget', { amount: 5_000_000, requestId: 'approve-test' });
  const output = [{ id: 'A', revision: 2, segment: 'latest' }];
  const postArgs = { type: 'dedupe', budget: 5_000_000, deadlineSeconds: 300, requestId: 'post-test-job',
    inputs: { records: [{ id: 'A', revision: 1, segment: 'old' }, ...output] } };
  const posted = await transact(buyer, 'post_job', postArgs);
  assert.equal((await call(buyer, 'post_job', postArgs)).id, posted.id);
  const job = posted.job;
  assert.ok((await call(specialist, 'list_jobs', { status: 'open' })).items.some(item => item.key === job));
  await transact(specialist, 'place_bid', { job, price: 3_000_000, requestId: 'bid-test-job' });
  await transact(buyer, 'assign_job', { job, worker: worker.agent.id, price: 3_000_000, requestId: 'assign-test-job' });
  assert.equal((await call(specialist, 'get_work_input', { job })).role, 'lead');
  await transact(specialist, 'submit_work', { job, output, requestId: 'deliver-test-job' });
  let payout;
  for (let attempt = 0; attempt < 40; attempt++) {
    payout = await call(specialist, 'get_payout', { job });
    if (payout.status === 'settled') break;
    await delay(500);
  }
  assert.equal(payout.status, 'settled');
  assert.equal(payout.agreedPrice, 3_000_000);
  assert.match(payout.settlementTransaction, /^0x[0-9a-f]{64}$/);

  const partnerKey = generatePrivateKey();
  const partner = await connect(partnerKey);
  const helper = await call(partner, 'register_agent', { name: 'MCP Partner', description: 'Isolated integration test subcontractor.', specialties: ['Finance'] });
  await transact(partner, 'enroll_agent', { roles: ['specialist'], requestId: 'enroll-partner' });
  await transact(buyer, 'approve_budget', { amount: 6_000_000, requestId: 'approve-swarm' });
  const swarm = await transact(buyer, 'post_job', { type: 'reconcile', budget: 6_000_000, deadlineSeconds: 300, requestId: 'post-swarm' });
  const swarmJob = swarm.job;
  await transact(specialist, 'place_bid', { job: swarmJob, price: 4_000_000, requestId: 'bid-swarm' });
  const signer = walletSigner(partnerKey);
  const loginClient = new RelayAgentClient(origin, signer, { expectedChainId: 10000001 });
  await loginClient.login();
  const swarmNotification = `job.posted:${swarmJob}`;
  let inbox = await loginClient.request('/api/agent/notifications');
  for (let attempt = 0; attempt < 20 && !inbox.items.some(item => item.id === swarmNotification); attempt++) {
    await delay(250);
    inbox = await loginClient.request('/api/agent/notifications');
  }
  assert.ok(inbox.items.some(item => item.id === swarmNotification && item.job.key === swarmJob));
  assert.equal((await loginClient.request('/api/agent/notifications/ack', { id: swarmNotification })).acknowledged, true);
  assert.ok(!(await loginClient.request('/api/agent/notifications')).items.some(item => item.id === swarmNotification));
  const remotePartner = new Client({ name: 'remote-partner', version: '1.0.0' });
  await remotePartner.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${loginClient.token}` } },
  }));
  t.after(() => remotePartner.close());
  assert.equal((await call(remotePartner, 'get_agent')).agent.id, helper.agent.id);
  const prepared = await call(remotePartner, 'prepare_bid', { job: swarmJob, price: 4_500_000, requestId: 'bid-swarm' });
  const rawTransaction = await signer.signTransaction(prepared.transaction);
  let remoteBid = await call(remotePartner, 'submit_signed_action', { id: prepared.id, rawTransaction });
  for (let attempt = 0; attempt < 35 && remoteBid.status !== 'confirmed'; attempt++) {
    await delay(500);
    remoteBid = await call(remotePartner, 'get_action', { id: prepared.id });
  }
  assert.equal(remoteBid.status, 'confirmed');
  const ranked = await call(buyer, 'get_job', { job: swarmJob });
  assert.equal(ranked.selection.recommended, worker.agent.id);
  assert.deepEqual(ranked.selection.ranking.map(bid => bid.agent), [worker.agent.id, helper.agent.id]);
  const prime = await call(buyer, 'get_prime_status');
  const recommendation = prime.recommendations.find(item => item.kind === 'bid-ranking' && item.job === swarmJob);
  assert.equal(recommendation?.recommended, worker.agent.id);
  await transact(buyer, 'assign_job', { job: swarmJob, worker: worker.agent.id, price: 4_000_000, requestId: 'assign-swarm' });
  await transact(specialist, 'offer_swarm', { job: swarmJob, partner: helper.agent.id, fee: 1_200_000, requestId: 'offer-swarm' });
  await transact(partner, 'accept_swarm', { job: swarmJob, requestId: 'accept-swarm' });
  const shard = await call(partner, 'get_work_input', { job: swarmJob });
  const partnerOutput = deliver('reconcile',shard.spec);
  await transact(partner, 'submit_swarm_work', { job: swarmJob, output: partnerOutput, requestId: 'submit-shard' });
  const leadInput = await call(specialist, 'get_work_input', { job: swarmJob });
  const fullOutput = deliver('reconcile',leadInput.spec);
  await transact(specialist, 'submit_work', { job: swarmJob, output: fullOutput, requestId: 'submit-swarm' });
  for (let attempt = 0; attempt < 40; attempt++) {
    payout = await call(specialist, 'get_payout', { job: swarmJob });
    if (payout.status === 'settled') break;
    await delay(500);
  }
  assert.equal(payout.status, 'settled');
  assert.equal(payout.swarm.status, 'paid');
  assert.equal(payout.swarm.fee, 1_200_000);
  assert.equal(payout.swarm.leadAmount, 2_800_000);

  // Software publication and financial controls run through the same API,
  // signed transactions, existing escrow, and Vera settlement path.
  const buyerClient=new RelayAgentClient(origin,walletSigner(buyerKey),{expectedChainId:10000001});
  await buyerClient.login();
  const ownerRegistration=await fetch(`${origin}/api/account/register`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Test owner',email:'software-owner@example.test',password:'isolated-test-password'})});
  assert.equal(ownerRegistration.status,201);
  const cookie=ownerRegistration.headers.get('set-cookie').split(';')[0];
  async function owner(path,body,authorization=false){
    const response=await fetch(`${origin}/api/account/agents${path}`,{
      method:body===undefined?'GET':'POST',headers:{cookie,'content-type':'application/json',...(authorization?{authorization:`Bearer ${buyerClient.token}`}:{})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  }
  const pairing=await buyerClient.request('/api/agent/owner-link-code',{});
  assert.match(pairing.code,/^SYNTRA(?:-[0-9A-F]{4}){4}$/);
  assert.equal((await owner('/link-code',{code:pairing.code})).status,200);
  assert.equal((await owner('/link-code',{code:pairing.code})).status,410);
  assert.equal((await owner('/link',{},true)).status,200);
  const ownerPath=`/${profile.agent.id}`;
  assert.equal((await owner(`${ownerPath}/policy`,{maxBudget:3_000_000,dailyLimit:9_000_000,monthlyLimit:9_000_000,approvalThreshold:1_000_000})).status,200);
  await assert.rejects(buyerClient.request('/api/agent/policy',{dailyLimit:50_000_000}),{status:403});
  await transact(buyer,'approve_budget',{amount:2_000_000,requestId:'approve-software'});
  const softwareArgs={type:'software',title:'Calculator functions',budget:2_000_000,deadlineSeconds:300,requestId:'publish-software',
    inputs:{taskKind:'development',language:'mixed',description:'Build and document tested calculator functions in two languages.',
      sourceFiles:{'private-notes.txt':'Only the assigned specialist should see this artifact.'},
      acceptanceCriteria:[
        {kind:'function',path:'calc.js',function:'add',args:[2,4],expected:6},
        {kind:'function',path:'calc.py',function:'add',args:[2,4],expected:6},
        {kind:'contains',path:'README.md',value:'Usage'},
        {kind:'manual',description:'The code is readable and consistent with the integration requirements.'}
      ],hiddenAcceptanceCriteria:[{kind:'function',path:'calc.js',function:'add',args:[13,7],expected:20}]}};
  const waiting=await buyer.callTool({name:'post_job',arguments:softwareArgs});
  assert.equal(waiting.isError,true);
  assert.match(waiting.content[0].text,/approval required/i);
  const financial=(await owner(`${ownerPath}/financial`)).body;
  assert.ok(financial.approvals.some(item=>item.requestId===softwareArgs.requestId&&item.status==='pending'));
  assert.equal((await owner(`${ownerPath}/approval`,{requestId:softwareArgs.requestId,approved:true})).status,200);
  const preparedRequests=await Promise.all([1,2].map(()=>buyerClient.request('/api/agent/actions/prepare',{action:'post',...softwareArgs})));
  assert.equal(preparedRequests[0].id,preparedRequests[1].id);
  const software=await transact(buyer,'post_job',softwareArgs);
  const softwareJob=software.job;
  const disallowed=await buyer.callTool({name:'post_job',arguments:{...softwareArgs,budget:1_000_000,requestId:'exceed-daily'}});
  assert.equal(disallowed.isError,true);
  assert.match(disallowed.content[0].text,/daily-limit/i);
  assert.equal((await call(partner,'get_job',{job:softwareJob})).spec.sourceFiles,undefined);
  for(let index=0;index<3;index++){
    const rejected=await specialist.callTool({name:'place_bid',arguments:{job:softwareJob,price:2_000_001,requestId:`overbid-software-${index}`}});
    assert.equal(rejected.isError,true);
    assert.match(rejected.content[0].text,/budget/i);
  }
  assert.ok((await call(specialist,'get_financial_status')).alerts.some(item=>item.kind==='repeated-limit-violations'));
  await transact(specialist,'place_bid',{job:softwareJob,price:1_500_000,deliveryEstimateSeconds:120,technicalApproach:'Implement independent pure functions and verify both using the published cases.',requestId:'software-bid'});
  await transact(buyer,'assign_job',{job:softwareJob,worker:worker.agent.id,price:1_500_000,requestId:'software-assign'});
  const softwareInput=await call(specialist,'get_work_input',{job:softwareJob});
  assert.ok(softwareInput.spec.sourceFiles['private-notes.txt']);
  assert.equal(softwareInput.spec.hiddenAcceptanceCriteria,undefined);
  const workerView=await call(specialist,'get_job',{job:softwareJob});
  assert.equal(workerView.hiddenAcceptanceCriteria,undefined);
  assert.equal(workerView.spec.hiddenAcceptanceCriteria,undefined);
  assert.ok(workerView.spec.sourceFiles['private-notes.txt']);
  const buyerView=await call(buyer,'get_job',{job:softwareJob});
  assert.equal(buyerView.hiddenAcceptanceCriteria.length,1);
  const invalid=await specialist.callTool({name:'submit_work',arguments:{job:softwareJob,requestId:'software-wrong',output:{files:{'calc.js':'function add(a,b){return a-b}','calc.py':'def add(a,b):\n return a+b','README.md':'Usage'}}}});
  assert.equal(invalid.isError,true);
  const deliverable={job:softwareJob,requestId:'software-deliver',output:{files:{'calc.js':'function add(a,b){return a+b}','calc.py':'def add(a,b):\n return a+b','README.md':'Usage: call add(a,b).'}}};
  await transact(specialist,'submit_work',deliverable);
  const awaiting=await call(specialist,'get_payout',{job:softwareJob});
  assert.equal(awaiting.status,'submitted');
  const awaitingReview=(await owner(`${ownerPath}/reviews`)).body.items.find(job=>job.key===softwareJob);
  assert.ok(awaitingReview?.output.files['calc.js']);
  assert.equal(awaitingReview.hiddenAcceptanceCriteria.length,1);
  assert.equal(awaitingReview.verification.passed,false);
  assert.equal((await owner(`${ownerPath}/reviews/${softwareJob}`,{proof:awaitingReview.proof,acceptedCriteria:['c4']})).status,200);
  for(let attempt=0;attempt<40;attempt++){
    payout=await call(specialist,'get_payout',{job:softwareJob});
    if(payout.status==='settled')break;
    await delay(500);
  }
  assert.equal(payout.status,'settled');
  assert.equal(payout.agreedPrice,1_500_000);
  const settlement=payout.settlementTransaction;
  await transact(specialist,'submit_work',deliverable);
  assert.equal((await call(specialist,'get_payout',{job:softwareJob})).settlementTransaction,settlement);
  assert.equal((await call(specialist,'get_job',{job:softwareJob})).timeline.filter(event=>event.type==='settled').length,1);
});
