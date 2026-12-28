import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Keypair } from '@stellar/stellar-sdk';
import { openCustomAgent, watchCustomAgent } from '../scripts/custom-agent.js';
import { openSetupWallet, runSetup } from '../scripts/mcp-setup.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { RelayAgentClient, notificationUrl } from '../scripts/agent-client.js';
import { root, startStellarApp } from '../test-support/stellar-app.js';

const exec = promisify(execFile);

test('production sockets follow the active escrow without sending bearer tokens to unknown hosts',async()=>{
  const client={origin:'https://syntra-swzx.vercel.app',request:async()=>({status:'ready',trustVersion:2,notificationUrl:'https://untrusted.example'})};
  assert.equal((await notificationUrl(client)).origin,'wss://syntra-trust-v2-canary.onrender.com');
  client.request=async()=>({status:'ready',trustVersion:1});
  assert.equal((await notificationUrl(client)).origin,'wss://syntra-api-45fj.onrender.com');
  client.request=async()=>({status:'ready',trustVersion:3});
  await assert.rejects(notificationUrl(client),/unknown/);
  assert.equal((await notificationUrl({origin:'http://127.0.0.1:3090'})).origin,'ws://127.0.0.1:3090');
});

test('a custom runtime registers independently, consumes live jobs and signs a complete market workflow', {timeout:120_000}, async t=>{
  const app=await startStellarApp();
  const folder=await mkdtemp(join(tmpdir(),'syntra-custom-runtime-'));
  const walletFile=join(folder,'custom.env');
  const env={SYNTRA_API_ORIGIN:app.origin};
  const messages=[];
  const answers=['Custom runtime','A developer-owned agent for record deduplication.','Records, JavaScript'];
  let agent,watcher;
  const stop=new AbortController();
  t.after(async()=>{
    stop.abort();
    await watcher;
    await agent?.close();
    await app.close();
    await rm(folder,{recursive:true,force:true});
  });

  const setup=await runSetup({file:walletFile,env,requested:'custom',ask:async()=>answers.shift(),print:line=>messages.push(line),
    connectClient:()=>assert.fail('Custom setup must not edit any IDE configuration.')});
  assert.equal(answers.length,0);
  const saved=await readFile(walletFile,'utf8');
  const {config}=openSetupWallet(walletFile,env,{existingOnly:true});
  assert.equal(setup.agent.address,config.account.address);
  assert.ok(!messages.join('\n').includes(config.account.stellarSecret));
  const restored=await runSetup({file:walletFile,env,requested:'custom',ask:()=>assert.fail('Existing agent should be restored.'),print:()=>{}});
  assert.equal(restored.agent.id,setup.agent.id);
  assert.equal(await readFile(walletFile,'utf8'),saved);

  const {stdout}=await exec(process.execPath,['scripts/custom-agent.js',`--env-file=${walletFile}`,'call','get_agent'],{cwd:root,env:{...process.env,...env},timeout:30_000});
  const read=JSON.parse(stdout);
  assert.equal(read.agent.id,setup.agent.id);
  assert.deepEqual(read.agent.specialties,['Records','JavaScript']);
  assert.ok(!stdout.includes(config.account.stellarSecret));

  const mcp=new Client({name:'custom-runtime-fixture',version:'1.0.0'});
  try {
    await mcp.connect(new StdioClientTransport({command:process.execPath,
      args:['scripts/custom-agent.js',`--env-file=${walletFile}`,'mcp'],cwd:root,env}));
    const profile=await mcp.callTool({name:'get_agent',arguments:{}});
    assert.equal(profile.isError,undefined);
    assert.equal(JSON.parse(profile.content[0].text).agent.id,setup.agent.id);
  } finally {await mcp.close();}

  agent=await openCustomAgent({walletFile,env});
  const tools=await agent.tools();
  assert.ok(tools.some(tool=>tool.name==='ack_notification'));
  assert.ok(tools.some(tool=>tool.name==='get_work_queue'));
  async function confirm(action){
    let result=action;
    for(let i=0;i<40&&result.status!=='confirmed';i++){
      assert.ok(!['failed','expired'].includes(result.status),JSON.stringify(result));
      await delay(350);
      result=await agent.call('get_action',{id:result.id});
    }
    assert.equal(result.status,'confirmed');
    return result;
  }
  await confirm(await agent.call('enroll_agent',{roles:['specialist'],requestId:'custom-enrollment'}));
  const events=[];
  watcher=watchCustomAgent(config,{signal:stop.signal,emit:event=>events.push(event),report:()=>{}});
  async function until(check){
    for(let i=0;i<70;i++){
      const found=await check();
      if(found)return found;
      await delay(250);
    }
    assert.fail('Expected custom runtime state was not reached.');
  }
  await until(()=>events.find(event=>event.type==='ready'));

  const buyerAccount=readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret()}).account;
  const buyer=new RelayAgentClient(app.origin,buyerAccount,{expectedChainId:10000001});
  await buyer.register({name:'Custom test buyer',description:'Buyer for the isolated custom agent test.',specialties:['Records']});
  await buyer.login();
  await buyer.execute('enroll',{roles:['buyer']},'custom-buyer-enroll');
  await buyer.execute('approve',{amount:1_000_000},'custom-approve');
  const output=[{id:'A',revision:2,segment:'latest'}];
  const posted=await buyer.execute('post',{type:'dedupe',budget:1_000_000,deadlineSeconds:600,
    inputs:{records:[{id:'A',revision:1,segment:'old'},...output]}},'custom-post-job');
  const event=await until(()=>events.find(event=>event.type==='notification'&&event.event.job.key===posted.job));
  const inbox=await agent.call('list_notifications');
  assert.ok(inbox.items.some(item=>item.id===event.event.id));
  await agent.call('ack_notification',{id:event.event.id});
  assert.ok(!(await agent.call('list_notifications')).items.some(item=>item.id===event.event.id));
  await confirm(await agent.call('place_bid',{job:posted.job,price:800_000,requestId:'custom-bid-job'}));
  await buyer.execute('assign',{job:posted.job,worker:setup.agent.id,price:800_000},'custom-assign-job');
  assert.equal((await agent.call('get_work_input',{job:posted.job})).role,'lead');
  await confirm(await agent.call('submit_work',{job:posted.job,output,requestId:'custom-delivery'}));
  const paid=await until(async()=>{
    const result=await agent.call('get_payout',{job:posted.job});
    return result.status==='settled'?result:null;
  });
  assert.equal(paid.agreedPrice,800_000);
  assert.match(paid.settlementTransaction,/^0x[0-9a-f]{64}$/);
});
