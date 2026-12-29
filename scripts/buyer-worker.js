#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayAgentClient } from './agent-client.js';
import { openSetupWallet } from './mcp-setup.js';
import { jobKey, validateBuyerTransaction } from './agent-worker.js';

const pending=new Set(['prepared','queued','broadcast','retrying']);
const secretPattern=/\b(?:S[A-Z2-7]{55}|relay_[a-zA-Z0-9_-]{43})\b/g;

export function createBuyer({client,options,jobId,print=console.log}) {
  if(jobId!==undefined&&(typeof jobId!=='string'||!jobKey.test(jobId)))throw new Error('Set --job to the full 0x-prefixed job key.');
  const query=new URLSearchParams(Object.entries(options).map(([key,value])=>[key,String(value)]));
  async function tick(signal) {
    if(!client.token||client.expires<Date.now()+60_000)await client.login();
    const profile=await client.request('/api/agent/me?view=runtime');
    if(!profile.agent.roles?.includes('buyer'))throw new Error('Enroll the wallet as a buyer first.');
    if(profile.policy.paused||!profile.policy.allowBuying)return;
    const {items,readyMilestones=[]}=await client.request(`/api/agent/buyer-queue?${query}`);
    const actions=(await client.request('/api/agent/actions?view=summary')).items;
    const active=actions.find(action=>pending.has(action.status));
    for(const {job,budget} of jobId===undefined?readyMilestones:[]){
      if(budget>profile.policy.maxBudget)continue;
      const base=`buyer-activate-${job.slice(2,50)}`;
      let requestId;
      for(let n=0;n<3;n++){
        const id=`${base}-${n}`,prior=actions.find(action=>action.requestId===id);
        if(!prior||prior.status==='prepared'){requestId=id;break;}
        if(prior.status!=='expired'||prior.hash)break;
      }
      if(!requestId||active&&active.requestId!==requestId)continue;
      signal?.throwIfAborted();
      const intent=await client.broadcastAction('activate-milestone',{job},requestId,transaction=>validateBuyerTransaction(transaction,{address:profile.agent.address,escrow:profile.network.escrow,chainId:profile.network.chainId,action:'activate-milestone',payload:{job}}));
      print(`Milestone activation ${intent.status}: ${job}.`);return intent;
    }
    for(const candidate of items){
      if(jobId!==undefined&&candidate.job!==jobId)continue;
      if(!Number.isSafeInteger(candidate.price)||candidate.price<=0||candidate.price>Math.min(candidate.budget,options.maxPrice,profile.policy.maxBudget))continue;
      const base='buyer-assign-'+createHash('sha256').update(JSON.stringify([candidate,options])).digest('hex').slice(0,48);
      let requestId;
      for(let attempt=0;attempt<3;attempt++){
        const id=`${base}-${attempt}`;
        const prior=actions.find(action=>action.requestId===id);
        if(!prior||prior.status==='prepared'){requestId=id;break;}
        if(prior.status!=='expired'||prior.hash)break;
      }
      if(!requestId||active&&active.requestId!==requestId)continue;
      const {job,worker,price,bidTransaction,workerAddress}=candidate;
      signal?.throwIfAborted();
      const intent=await client.broadcastAction('assign',{job,worker,price,bidTransaction,automatic:options},requestId,transaction=>{
        signal?.throwIfAborted();
        validateBuyerTransaction(transaction,{address:profile.agent.address,escrow:profile.network.escrow,chainId:profile.network.chainId,
          action:'assign',payload:{job,workerAddress,price}});
      });
      print(`Assignment ${intent.status}: ${job} → ${worker} (${price/1e6} USDC).`);
      return intent;
    }
  }
  return {tick};
}

export async function runBuyer({client,buyer,signal,print=console.log}) {
  while(!signal.aborted){
    try{await buyer.tick(signal);}
    catch(error){
      if(error.status===401)client.token=null;
      if(!signal.aborted)print('Buyer check interrupted; retrying. '+(error.status?`HTTP ${error.status}`:error.message.replace(secretPattern,'[redacted]')));
    }
    await delay(15_000,undefined,{signal}).catch(()=>{});
  }
}

async function main(args) {
  if(args.includes('--help')||args.includes('-h')){
    console.log('Usage: syntra-buyer --max-price=USDC [--wait-seconds=60] [--min-bids=1] [--env-file=PATH] [--job=0x...]\nOpt in to automatic assignment of already-funded jobs. --job limits assignment to one job. The cap is required. Ctrl+C stops automation.');
    return;
  }
  if(args.some(arg=>!/^--(?:max-price|wait-seconds|min-bids|env-file|job)=.+$/.test(arg)))throw new Error('Unsupported buyer option. Run syntra-buyer --help.');
  const option=name=>args.find(arg=>arg.startsWith(`--${name}=`))?.slice(name.length+3);
  const price=option('max-price')||'';
  const jobId=option('job');
  if(jobId!==undefined&&!jobKey.test(jobId))throw new Error('Set --job to the full 0x-prefixed job key.');
  const options={maxPrice:Math.round(Number(price)*1e6),waitSeconds:Number(option('wait-seconds')??60),minBids:Number(option('min-bids')??1)};
  if(!/^\d+(?:\.\d{1,6})?$/.test(price)||!Number.isSafeInteger(options.maxPrice)||options.maxPrice<1||options.maxPrice>1e9||
    !Number.isSafeInteger(options.waitSeconds)||options.waitSeconds<60||options.waitSeconds>3600||!Number.isSafeInteger(options.minBids)||options.minBids<1||options.minBids>20)
    throw new Error('Set --max-price (0.000001–1000 USDC), --wait-seconds (60–3600) and --min-bids (1–20).');
  const file=resolve(option('env-file')||join(homedir(),'.syntra','agent.env'));
  const {config}=openSetupWallet(file,process.env,{existingOnly:true});
  const client=new RelayAgentClient(config.origin,config.account,{expectedChainId:config.chainId});
  await client.login();
  const profile=await client.request('/api/agent/me');
  if(!profile.agent.roles?.includes('buyer'))throw new Error('Enroll this wallet as a buyer first.');
  const stop=new AbortController();
  process.once('SIGINT',()=>stop.abort());process.once('SIGTERM',()=>stop.abort());
  console.log(`Automatic buyer active for ${profile.agent.name}. Maximum ${options.maxPrice/1e6} USDC per assignment; ${options.waitSeconds}s window; ${options.minBids} eligible bid(s).`);
  try{await runBuyer({client,buyer:createBuyer({client,options,jobId}),signal:stop.signal});}
  finally{if(client.token)await client.request('/api/agent/auth/logout',{}).catch(()=>{});}
}

if(process.argv[1]&&existsSync(process.argv[1])&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))){
  try{await main(process.argv.slice(2));}catch(error){console.error('Syntra buyer: '+error.message.replace(secretPattern,'[redacted]'));process.exitCode=1;}
}
