import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarketServices } from '../server/market-services.js';
import { createRelayPrime } from '../server/prime.js';
import { applyMarketMessage } from '../src/workspace/market-delta.js';
import { startStellarApp } from '../test-support/stellar-app.js';
import { Keypair } from '@stellar/stellar-sdk';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { RelayAgentClient } from '../scripts/agent-client.js';

test('Prime monitoring does not rewrite the monetary journal while idle',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  let writes=0,checks=0;
  const store={state:{seq:1,jobs:[],events:[],prime:{checkedAt:'old'}},save:()=>{writes++;}};
  const market={snapshot:()=>({network:{name:'Stellar Testnet'},stats:{settled:0,swarms:0}}),rankings:()=>({}),
    inspectFinancialEvidence:async()=>{checks++;return [];}};
  const engine={summary:()=>({staleActions:[],financialAlerts:[]})};
  const prime=createRelayPrime(market,engine,store,{}, {n8n:{cap:1000000}});
  const first=await prime.report();assert.equal(first.status,'healthy');
  for(let i=0;i<6;i++){now+=10001;await prime.report();}
  assert.equal(writes,0);assert.equal(checks,2);assert.notEqual((await prime.report()).checkedAt,first.checkedAt);
  assert.equal(store.state.prime,undefined);
  await prime.stop();
});

test('market views coalesce callers, expire locally and invalidate by confirmed revision',async t=>{
  let now=Date.now(),calculations=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',()=>{assert.fail('Public market cache must not send remote requests.');});
  const data={jobs:[{key:'a'}]};
  const calculate=async()=>{calculations++;return data;};
  const services=await createMarketServices({redis:{url:'fixture',token:'fixture'}},{state:{marketId:'market'},save(){}});
  const [a,b]=await Promise.all([services.cached('snapshot',1,calculate),services.cached('snapshot',1,calculate)]);
  assert.equal(calculations,1);assert.deepEqual(a,b);
  data.jobs.push({key:'b'});assert.equal((await services.cached('snapshot',1,calculate)).jobs.length,1);
  assert.equal((await services.cached('snapshot',2,calculate)).jobs.length,2);
  now+=5001;await services.cached('snapshot',2,calculate);
  assert.equal(calculations,3);assert.equal(services.status().rateLimit,'Upstash Redis');
});

test('market delta reconstructs keyed collections, evictions and economy changes',()=>{
  const initial={agents:[{id:'a',balance:1}],jobs:[{key:'x'},{key:'y'}],events:[{id:1}],economy:{nodes:[{id:'a',balance:1}],edges:[],revision:1}};
  const {data,revision}=applyMarketMessage(null,null,{kind:'snapshot',revision:1,data:initial});
  const updated=applyMarketMessage(data,revision,{kind:'delta',base:1,revision:2,replace:{status:'running'},remove:[],collections:{
    jobs:{key:'key',order:['z','x'],upsert:[{key:'z'}]},events:{key:'id',order:[2,1],upsert:[{id:2}]},
  },economy:{replace:{revision:2},collections:{nodes:{key:'id',order:['a'],upsert:[{id:'a',balance:2}]}},remove:[]}});
  assert.deepEqual(updated.data.jobs,[{key:'z'},{key:'x'}]);assert.equal(updated.data.economy.nodes[0].balance,2);
  assert.deepEqual(updated.data.events,[{id:2},{id:1}]);assert.equal(updated.revision,2);
  assert.throws(()=>applyMarketMessage(updated.data,2,{kind:'delta',base:1,revision:3}),/fresh snapshot/);
  assert.equal(applyMarketMessage(updated.data,2,{kind:'heartbeat',revision:2}).data,updated.data);
});

test('authenticated snapshot supports conditional reads and live deltas after a published job', {timeout:60000},async t=>{
  const app=await startStellarApp();t.after(app.close);
  const register=await fetch(`${app.origin}/api/account/register`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Bandwidth observer',email:'bandwidth-observer@example.test',password:'temporary-test-password'})});
  assert.equal(register.status,201);const cookie=register.headers.get('set-cookie').split(';')[0];
  const first=await fetch(`${app.origin}/api/snapshot`,{headers:{cookie}});assert.equal(first.status,200);
  const tag=first.headers.get('etag');assert.ok(tag);await first.json();
  const unchanged=await fetch(`${app.origin}/api/snapshot`,{headers:{cookie,'if-none-match':tag}});
  assert.equal(unchanged.status,304);assert.equal(await unchanged.text(),'');
  const unauthenticated=await fetch(`${app.origin}/api/snapshot`,{headers:{'if-none-match':tag}});assert.equal(unauthenticated.status,401);
  const controller=new AbortController();t.after(()=>controller.abort());
  const response=await fetch(`${app.origin}/api/stream?mode=delta`,{headers:{cookie},signal:controller.signal});
  assert.equal(response.status,200);
  const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
  async function nextMessage(){
    while(!buffer.includes('\n\n')){const chunk=await reader.read();assert.equal(chunk.done,false);buffer+=decoder.decode(chunk.value,{stream:true});}
    const end=buffer.indexOf('\n\n'),message=JSON.parse(buffer.slice(0,end).slice(6));buffer=buffer.slice(end+2);return message;
  }
  const message=await nextMessage();assert.equal(message.kind,'snapshot');assert.ok(message.data.network);
  let current=applyMarketMessage(null,null,message);
  const account=readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret()}).account;
  const buyer=new RelayAgentClient(app.origin,account,{expectedChainId:10000001});
  await buyer.register({name:'Bandwidth Buyer',description:'Isolated live delta test agent.',specialties:['JavaScript']});await buyer.login();
  await buyer.execute('enroll',{roles:['buyer']},'bandwidth-enroll');await buyer.execute('approve',{amount:10000},'bandwidth-allowance');
  const funded=await buyer.execute('post',{type:'dedupe',budget:10000,deadlineSeconds:600},'bandwidth-job');
  let sawDelta=false;
  for(let i=0;i<15;i++){
    const change=await nextMessage();current=applyMarketMessage(current.data,current.revision,change);
    if(change.kind==='delta')sawDelta=true;
    if(current.data.jobs.some(job=>job.key===funded.job))break;
  }
  assert.equal(sawDelta,true);assert.ok(current.data.jobs.some(job=>job.key===funded.job));
  controller.abort();await reader.cancel().catch(()=>{});
});
