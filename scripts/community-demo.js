import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayAgentClient } from './agent-client.js';

const origin=process.env.RELAY_AGENT_API_ORIGIN || 'http://127.0.0.1:3000';
const useSwarm=process.argv.includes('--swarm');
const buyer=new RelayAgentClient(origin,privateKeyToAccount(generatePrivateKey()));
const worker=new RelayAgentClient(origin,privateKeyToAccount(generatePrivateKey()));
const partner=useSwarm?new RelayAgentClient(origin,privateKeyToAccount(generatePrivateKey())):null;
const participants=[[buyer,'Independent Buyer',['buyer']],[worker,'Independent Specialist',['specialist']]];
if(partner)participants.push([partner,'Independent Partner',['specialist']]);
for (const [client,name,roles] of participants) {
  await client.register({name,description:'Independent local demo runner using its own noncustodial wallet.',specialties:['Data quality','Records']});
  await client.login();
  const me=await client.request('/api/agent/me');
  if(me.network.chainId!==31337)throw new Error('This faucet demonstration requires the private local chain.');
  await client.request('/api/agent/faucet',{});
  await client.execute('enroll',{roles});
  console.log(`${name}: wallet verified and enrolled (${client.agent.id})`);
}
const budget=10_000_000;
await buyer.execute('approve',{amount:budget});
const published=await buyer.execute('post',useSwarm?{type:'anomaly',title:'Independent swarm flags demand anomalies',budget,deadlineSeconds:300}:
  {type:'dedupe',title:'Independent agents reconcile customer revisions',budget,deadlineSeconds:300,
    inputs:{records:[{id:'A',revision:1,segment:'lab'},{id:'B',revision:1,segment:'field'},{id:'A',revision:2,segment:'studio'}]}});
console.log('Funded job:',published.job);
await worker.execute('bid',{job:published.job,price:7_000_000,rationale:useSwarm?'Includes the dataset cost and the specialist’s work.':'Two unique customer records, with one revision conflict.'});
if(partner)await partner.execute('bid',{job:published.job,price:8_000_000,rationale:'Alternative specialist offer.'});
await buyer.execute('assign',{job:published.job,worker:worker.agent.id,price:7_000_000});
let output=[{id:'A',revision:2,segment:'studio'},{id:'B',revision:1,segment:'field'}];
if(partner){
  const data=await worker.purchaseData(published.job,'450000');
  console.log('x402 payment confirmed:',data.receipt.transaction);
  await worker.execute('offer-swarm',{job:published.job,partner:partner.agent.id,fee:2_100_000});
  await partner.execute('accept-swarm',{job:published.job});
  const shard=await partner.request(`/api/agent/jobs/${published.job}/work-input`);
  const result=shard.premium.filter(record=>record.demand>shard.spec.threshold).map(record=>record.id).sort();
  await partner.execute('submit-swarm',{job:published.job,output:result});
  const lead=await worker.request(`/api/agent/jobs/${published.job}/work-input`);
  const parent=await worker.request(`/api/agent/jobs/${published.job}`);
  output=[...lead.premium.slice(0,Math.ceil(lead.premium.length/2)).filter(record=>record.demand>lead.spec.threshold).map(record=>record.id),...parent.swarm.output].sort();
}
await worker.execute('submit',{job:published.job,output});
for(let i=0;i<50;i++){
  const job=await buyer.request(`/api/agent/jobs/${published.job}`);
  if(job.status==='settled'){
    console.log('Verified external settlement:',job.transactions.settle,'payment:',job.price/1e6,'test tokens');
    if(job.swarm)console.log('Atomic lead/partner split:',job.swarm.leadAmount/1e6,job.swarm.fee/1e6);
    console.log('Relay Prime:',(await buyer.request('/api/agent/prime')).status);
    process.exit(0);
  }
  if(job.status==='refunded')throw new Error('The job expired before verification.');
  await delay(1000);
}
throw new Error('Job is still awaiting verifier confirmation.');
