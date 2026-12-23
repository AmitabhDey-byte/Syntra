import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { HttpError } from '../server/http.js';
import { createWalletTransfers } from '../server/wallet-transfers.js';
import { ensureWalletReturnEligible } from '../server/wallet-return-guard.js';
import { runWalletReturn, verifyReturnTransaction } from '../scripts/wallet-return.js';

const issuer='GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const usdc=new Asset('USDC',issuer);
const stellarAsset=usdc.contractId(Networks.TESTNET);
const missing=()=>Object.assign(new Error('Not found'),{response:{status:404}});
const hashOf=tx=>Buffer.from(tx.hash()).toString('hex');

test('wallet funding and returns enforce ownership, the exact transaction and durable retry',async t=>{
  const db=openAppDatabase(':memory:');t.after(()=>db.close());
  const identity=await createIdentityStore(db,'');
  const key=Keypair.random(), agentKey=Keypair.random(), stranger=Keypair.random();
  const owner={id:'owner'}, agent={id:'agent',name:'Agent',address:agentKey.publicKey()};
  await identity.query('INSERT INTO @users (id,name,email,salt,password,created) VALUES (?,?,?,?,?,?)',owner.id,'Owner','owner@example.test','','',Date.now());
  await identity.query('INSERT INTO @registered_agents VALUES (?,?,?,?,?,?,?)',agent.id,agent.address,'Agent',agent.address,'Test agent',['Python'].join(''),Date.now());
  await identity.query('INSERT INTO @agent_owners VALUES (?,?,?)',agent.id,owner.id,Date.now());
  const registry={
    async requireOwner(user,id){if(user.id!==owner.id||id!==agent.id)throw new HttpError(403,'Forbidden');},
    async profile(id){return id===agent.id?agent:null;},
    async ownedAgents(user){return user.id===owner.id?[agent]:[];},
  };
  let trusted=true, timeout=true, sequence=100, paused=false, submissions=0, resolutions=0;
  let clock=Date.now(), ledgerTime=clock;
  const receipts=new Map();
  const horizon={
    async loadAccount(address){
      const account=new Account(address,String(sequence));
      account.balances=[{asset_type:'native',balance:'100.0000000'}];
      if(trusted||address===key.publicKey())account.balances.push({asset_type:'credit_alphanum4',asset_code:'USDC',asset_issuer:issuer,balance:'12.0000000'});
      return account;
    },
    transactions:()=>({transaction:hash=>({async call(){if(!receipts.has(hash))throw missing();return receipts.get(hash);}})}),
    ledgers:()=>({order:()=>({limit:()=>({async call(){return {records:[{closed_at:new Date(ledgerTime).toISOString()}]};}})})}),
    async submitTransaction(tx){
      submissions++;
      const hash=hashOf(tx);
      if(timeout)throw new Error('Horizon response timed out');
      sequence++;const result={hash,successful:true};receipts.set(hash,result);return result;
    },
  };
  const settings={identity,registry,config:{stellar:true,chainId:10000001,stellarAsset},horizon,now:()=>clock,
    walletAuth:{async walletFor(id){return id===owner.id?{address:key.publicKey(),network:'stellar:testnet'}:null;}},
    async ensureReturnEligible(){if(!paused)throw new HttpError(409,'Pause first');},onConfirmed:()=>{resolutions++;},
  };
  let transfers=createWalletTransfers(settings);
  const request={agentId:agent.id,asset:'USDC',amount:'1.2500000',requestId:'fund-integration-01'};
  await assert.rejects(transfers.prepareFunding({id:'other'},request),{status:403});
  trusted=false;
  await assert.rejects(transfers.prepareFunding(owner,request),{status:409});
  trusted=true;
  const first=await transfers.prepareFunding(owner,request);
  assert.equal(first.amount,'1.25');assert.equal(first.destination,agent.address);
  assert.equal((await transfers.prepareFunding(owner,request)).id,first.id);
  await assert.rejects(transfers.prepareFunding(owner,{...request,amount:'1.26'}),{status:409});
  await assert.rejects(transfers.prepareFunding(owner,{...request,requestId:'another-fund-01'}),{status:409});
  const tx=TransactionBuilder.fromXDR(first.xdr,Networks.TESTNET);
  tx.sign(stranger);
  await assert.rejects(transfers.submitFunding(owner,first.id,{signedXdr:tx.toXDR()}),{status:422});
  tx.sign(key);
  assert.equal((await transfers.submitFunding(owner,first.id,{signedXdr:tx.toXDR()})).status,'pending');
  assert.equal(submissions,1);
  transfers=createWalletTransfers(settings);
  timeout=false;
  const settled=await transfers.submitFunding(owner,first.id,{});
  assert.equal(settled.status,'confirmed');assert.equal(settled.hash,first.hash);
  assert.equal((await transfers.submitFunding(owner,first.id,{})).status,'confirmed');
  assert.equal(submissions,2);assert.equal(resolutions,1);
  assert.equal((await transfers.overview(owner)).wallet.usdcTrustline,true);
  await assert.rejects(transfers.fundingStatus({id:'other'},first.id),{status:404});

  const cashOut={asset:'USDC',amount:'0.4',requestId:'return-integration-01'};
  await assert.rejects(transfers.prepareReturn(agent,cashOut),{status:409});
  paused=true;
  const previous=await transfers.prepareReturn(agent,{...cashOut,amount:'0.3',requestId:'return-expired-01'});
  ledgerTime=clock-10000;
  await identity.query('UPDATE @wallet_transfers SET expires=? WHERE id=?',clock-3000,previous.id);
  assert.equal(await transfers.hasPendingReturn(agent.id),true);
  ledgerTime=clock;
  sequence++;
  // The index has advanced but a hash lookup can miss a payment. A consumed
  // sequence must keep this row active until the receipt is recovered.
  assert.equal((await transfers.returnStatus(agent,previous.id)).status,'prepared');
  sequence--;
  assert.equal((await transfers.returnStatus(agent,previous.id)).status,'expired');
  assert.equal(await transfers.hasPendingReturn(agent.id),false);
  const returning=await transfers.prepareReturn(agent,cashOut);
  assert.equal(returning.destination,key.publicKey());
  assert.equal(await transfers.hasPendingReturn(agent.id),true);
  verifyReturnTransaction(returning,{...cashOut,source:agent.address,destination:key.publicKey()});
  assert.throws(()=>verifyReturnTransaction(returning,{...cashOut,source:agent.address,destination:stranger.publicKey()}),/does not match/);
  const signedReturn=TransactionBuilder.fromXDR(returning.xdr,Networks.TESTNET);signedReturn.sign(agentKey);
  assert.equal((await transfers.submitReturn(agent,returning.id,{signedXdr:signedReturn.toXDR()})).status,'confirmed');
  assert.equal((await transfers.ownerReturnStatus(owner,returning.id)).status,'confirmed');
  await assert.rejects(transfers.ownerReturnStatus({id:'other'},returning.id),{status:404});
  assert.equal(await transfers.hasPendingReturn(agent.id),false);
});

test('agent returns require a paused owner-managed agent without live liabilities',async()=>{
  let policy={ownerManaged:true,paused:false}, reserved=0, flushed=false;
  const state={jobs:[],agentIntents:{}};
  const deps={registry:{policy:async()=>policy},finance:{report:()=>({usage:{reserved}})},
    store:{state,async flush(options){assert.equal(options.requireWriter,true);flushed=true;}}};
  const agent={id:'bot'};
  await assert.rejects(ensureWalletReturnEligible(agent,deps),/must pause/);
  policy={...policy,paused:true};state.jobs=[{external:true,status:'open',bids:[{agent:'bot'}]}];
  await assert.rejects(ensureWalletReturnEligible(agent,deps),/open bids/);
  state.jobs[0].status='settled';state.agentIntents.one={agent:'bot',status:'failed',financialUncertain:true};
  await assert.rejects(ensureWalletReturnEligible(agent,deps),/pending transactions/);
  state.agentIntents={};reserved=1;
  await assert.rejects(ensureWalletReturnEligible(agent,deps),/spending reservations/);
  reserved=0;await ensureWalletReturnEligible(agent,deps);assert.equal(flushed,true);
});

test('local return resumes an interrupted request using the same ID and signer',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'syntra-return-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const key=Keypair.random(), recipient=Keypair.random().publicKey(), address=key.publicKey();
  const transaction=new TransactionBuilder(new Account(address,'100'),{fee:'1000',networkPassphrase:Networks.TESTNET})
    .addOperation(Operation.payment({destination:recipient,amount:'0.5',asset:usdc})).setTimeout(120).build();
  const intent={id:'transfer',source:address,destination:recipient,asset:'USDC',amount:'0.5',hash:hashOf(transaction),xdr:transaction.toXDR()};
  let requestId, afterTimeout=false, signed=0;
  const config={origin:'https://syntra.example',chainId:10000001,account:{address,stellarSecret:key.secret(),async signTransaction({xdr}){
    assert.equal(xdr,intent.xdr);transaction.sign(key);signed++;return transaction.toXDR();
  }}};
  const client={token:'local-test',async login(){},async request(path,body){
    if(path.endsWith('return-destination'))return {network:'stellar:testnet',address:recipient,agent:{address}};
    if(path.endsWith('prepare')){requestId ||= body.requestId;assert.equal(body.requestId,requestId);return {...intent,status:afterTimeout?'pending':'prepared'};}
    if(path.endsWith('submit')){assert.ok(body.signedXdr);afterTimeout=true;throw new Error('submit response timed out');}
    if(path.endsWith('logout'))return {};
    return {...intent,status:'confirmed'};
  }};
  const prompts=['USDC','0.5','y','RETURN'];
  const options={config,client,file:join(directory,'agent.env'),ask:async()=>prompts.shift(),print:()=>{}};
  await assert.rejects(runWalletReturn(options),/timed out/);
  assert.equal((await runWalletReturn(options)).status,'confirmed');assert.equal(signed,1);
});
