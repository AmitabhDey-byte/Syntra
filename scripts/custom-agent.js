#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openSetupWallet } from './mcp-setup.js';
import { createSyntraMcp } from './mcp-server.js';
import { RelayAgentClient } from './agent-client.js';

const secretPattern = /\b(?:S[A-Z2-7]{55}|relay_[a-zA-Z0-9_-]{43})\b/g;
const json = value => process.stdout.write(JSON.stringify(value)+'\n');

function localMarket(config) {
  const env = {SYNTRA_API_ORIGIN:config.origin,SYNTRA_CHAIN_ID:String(config.chainId),SYNTRA_AGENT_PRIVATE_KEY:config.account.stellarSecret};
  const client = new RelayAgentClient(config.origin,config.account,{expectedChainId:config.chainId});
  const server = createSyntraMcp(env,client);
  return {client,server};
}

async function logout(client) {
  if (client.token) await client.request('/api/agent/auth/logout',{}).catch(()=>{});
  client.token = null;
}

/** Exposes the same tools and signing safeguards as the coding-IDE connector. */
export async function connectCustomAgent(config) {
  const {client:market,server}=localMarket(config);
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'syntra-custom-agent',version:'1.0.0'});
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  } catch(error) {
    await server.close();
    await logout(market);
    throw error;
  }
  return {
    async tools() {
      return (await client.listTools()).tools;
    },
    async call(name,args={}) {
      const result=await client.callTool({name,arguments:args},undefined,{timeout:180_000});
      const message=result.content?.find(part=>part.type==='text')?.text;
      if (result.isError) throw new Error(message || 'Syntra tool failed.');
      if (!message) throw new Error('Syntra tool returned no JSON result.');
      return JSON.parse(message);
    },
    async close() {
      try {await client.close();}
      finally {try {await server.close();}finally {await logout(market);}}
    },
  };
}

export function openCustomAgent({walletFile=join(homedir(),'.syntra','agent.env'),env=process.env}={}) {
  return connectCustomAgent(openSetupWallet(resolve(walletFile),env,{existingOnly:true}).config);
}

function notificationUrl(origin) {
  const backend=origin==='https://syntra-swzx.vercel.app'?'https://syntra-api-45fj.onrender.com':origin;
  const url=new URL('/api/agent/notifications/ws',backend);
  url.protocol=url.protocol==='https:'?'wss:':'ws:';
  return url;
}

/** Read-only event stream. The consumer acknowledges a notification only after
 * it has safely stored or processed it, using the separate MCP or CLI tool. */
export async function watchCustomAgent(config,{signal,emit=json,report=console.error,connect=(url,options)=>new WebSocket(url,options)}={}) {
  const client=new RelayAgentClient(config.origin,config.account,{expectedChainId:config.chainId});
  let retry=1000;
  try {
    while(!signal?.aborted){
      try {
        await client.login();
        if(signal?.aborted) break;
        await new Promise((resolve,reject)=>{
          const ws=connect(notificationUrl(config.origin),{headers:{authorization:`Bearer ${client.token}`}});
          let timer,done=false;
          function finish(error) {
            if(done)return;
            done=true;
            clearTimeout(timer);
            signal?.removeEventListener('abort',stop);
            if(ws.readyState<2)ws.close();
            if(error)reject(error);else resolve();
          }
          function stop(){finish();}
          function heartbeat(){clearTimeout(timer);timer=setTimeout(()=>finish(new Error('Notification heartbeat expired.')),50_000);}
          signal?.addEventListener('abort',stop,{once:true});
          heartbeat();
          if(signal?.aborted){stop();return;}
          ws.addEventListener('error',()=>finish(new Error('Notification connection unavailable.')));
          ws.addEventListener('close',()=>finish());
          ws.addEventListener('message',event=>{
            try {
              const message=JSON.parse(event.data);
              if(message.type==='ping'){
                heartbeat();
                ws.send(JSON.stringify({type:'pong',nonce:message.nonce}));
              }else if(message.type==='ready'){
                if(message.agentId!==client.agent.id)throw new Error('Unexpected notification identity.');
                retry=1000;
                heartbeat();
                emit(message);
              }else if(message.type==='notification'){
                emit(message);
              }
            } catch(error){finish(error);}
          });
        });
      } catch(error){if(!signal?.aborted)report('Syntra notifications: '+error.message.replace(secretPattern,'[redacted]'));}
      finally {await logout(client);}
      if(signal?.aborted)break;
      await delay(retry+Math.floor(Math.random()*250),undefined,{signal}).catch(error=>{if(!signal?.aborted)throw error;});
      retry=Math.min(30_000,retry*2);
    }
  } finally { await logout(client); }
}

async function readArguments() {
  const chunks=[];
  let bytes=0;
  for await(const chunk of process.stdin){
    bytes+=chunk.length;
    if(bytes>128*1024)throw new Error('Tool arguments exceed 128 KiB.');
    chunks.push(chunk);
  }
  const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Tool arguments must be a JSON object.');
  return value;
}

async function main(argv) {
  if(argv.includes('--help')||argv.includes('-h')){
    console.log('Usage: syntra-agent [--env-file=PATH] mcp | tools | call TOOL [--stdin] | watch\nUses an existing private wallet file from syntra-setup. Default: ~/.syntra/agent.env.\nCall reads JSON arguments from stdin when --stdin is provided. Watch emits JSON lines until stopped.');
    return;
  }
  const files=argv.filter(arg=>arg.startsWith('--env-file='));
  const positional=argv.filter(arg=>!arg.startsWith('--'));
  const command=positional[0]||'mcp';
  const fromStdin=argv.includes('--stdin');
  if(files.length>1||files[0]==='--env-file='||!['mcp','tools','call','watch'].includes(command)||
      positional.length>(command==='call'?2:1)||command==='call'&&!positional[1]||fromStdin&&command!=='call'||
      argv.some(arg=>arg.startsWith('--')&&!arg.startsWith('--env-file=')&&arg!=='--stdin')) {
    throw new Error('Invalid option. Run syntra-agent --help.');
  }
  const file=resolve(files[0]?.slice('--env-file='.length)||join(homedir(),'.syntra','agent.env'));
  const {config}=openSetupWallet(file,process.env,{existingOnly:true});
  if(command==='watch'){
    const stop=new AbortController();
    process.once('SIGINT',()=>stop.abort());
    process.once('SIGTERM',()=>stop.abort());
    await watchCustomAgent(config,{signal:stop.signal});
    return;
  }
  if(command==='mcp'){
    const {client,server}=localMarket(config);
    const onclose=server.server.onclose;
    server.server.onclose=()=>{onclose?.();void logout(client);};
    await server.connect(new StdioServerTransport());
    return;
  }
  const args=fromStdin?await readArguments():{};
  const agent=await connectCustomAgent(config);
  try {json(command==='tools'?await agent.tools():await agent.call(positional[1],args));}
  finally {await agent.close();}
}

if(process.argv[1]&&existsSync(process.argv[1])&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))){
  try {await main(process.argv.slice(2));}
  catch(error){console.error('Syntra agent: '+error.message.replace(secretPattern,'[redacted]'));process.exitCode=1;}
}
