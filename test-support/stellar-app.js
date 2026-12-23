import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { fixtureAsset, fixtureEscrow, fixtureRpc } from './stellar-rpc.js';

export const root = fileURLToPath(new URL('../', import.meta.url));
const preload = new URL('./stellar-rpc.js', import.meta.url).href;

export async function startStellarApp(extra = {}) {
  const socket = createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const origin=`http://127.0.0.1:${port}`;
  const data=await mkdtemp(join(tmpdir(),'syntra-stellar-fixture-'));
  const python=process.env.RELAY_PYTHON || (process.platform==='win32'?'python':'python3');
  const env = { ...process.env, ...extra, NODE_ENV:'test', NODE_OPTIONS:`--import=${preload}`, HOST:'127.0.0.1', PORT:String(port), RELAY_SITE_ORIGIN:origin, RELAY_SECURE_COOKIE:'0',
    RELAY_MODE:'stellar-testnet', STELLAR_OPERATOR_SECRET:Keypair.random().secret(), STELLAR_RPC_URL:fixtureRpc,
    STELLAR_ESCROW_CONTRACT:fixtureEscrow, STELLAR_ASSET_CONTRACT:fixtureAsset, STELLAR_FUND_DEMO:'0',
    RELAY_AUTORUN:'0', RELAY_WARMUP:'0', RELAY_STATE_FILE:join(data,'journal.json'), RELAY_APP_DB:':memory:',
    RELAY_NEON_URL:'', UPSTASH_REDIS_REST_URL:'', UPSTASH_REDIS_REST_TOKEN:'',
    RELAY_N8N_LEDGER_URL:'', RELAY_N8N_SPEND_URL:'', RELAY_N8N_NEGOTIATION_URL:'', RELAY_N8N_SWARM_URL:'',
    RELAY_EXTERNAL_TRADING:'1', RELAY_EXTERNAL_MAX_BUDGET:'25000000', RELAY_EXTERNAL_DAILY_SPEND:'125000000',
    RELAY_EXTERNAL_MONTHLY_SPEND:'500000000',
  };
  const app=spawn(python,['-m','backend.run'],{cwd:root,env,windowsHide:true,stdio:['ignore','ignore','pipe']});
  let output='';
  app.stderr.on('data',chunk=>{output=(output+chunk).slice(-3500);});
  async function close() {
    if (app.exitCode===null && app.signalCode===null) {
      const done=once(app,'exit'); app.kill(); await done;
    }
    await rm(data,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
  for (let tries=0;tries<60;tries++) {
    try {
      const result=await fetch(`${origin}/api/health`,{signal:AbortSignal.timeout(1000)});
      if(result.ok)return {origin,close};
    } catch { /* Process is still starting. */ }
    if(app.exitCode!==null)break;
    await delay(250);
  }
  await close();
  throw new Error(`Fixture app failed to start: ${output}`);
}
