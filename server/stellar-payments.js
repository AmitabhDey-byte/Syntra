import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Address, Keypair, Networks, TransactionBuilder, authorizeInvocation, rpc } from '@stellar/stellar-sdk';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme as ClientScheme } from '@x402/stellar/exact/client';
import { ExactStellarScheme as FacilitatorScheme } from '@x402/stellar/exact/facilitator';
import { digest } from './work.js';

const network='stellar:testnet';
const day=86400000;
const ledgerCache=new Map();

export function createBoundedStellarSigner(secret,rpcUrl='https://soroban-testnet.stellar.org') {
  const keypair=Keypair.fromSecret(secret);
  const signer=createEd25519Signer(secret,network);
  return {...signer,async authorizeEntry(entry,_signer,expiration,passphrase){
    let cached=ledgerCache.get(rpcUrl);
    if(!cached||Date.now()-cached.at>=8000){
      cached={at:Date.now(),ledger:new rpc.Server(rpcUrl).getLatestLedger()};
      ledgerCache.set(rpcUrl,cached);
      cached.ledger.catch(()=>{if(ledgerCache.get(rpcUrl)===cached)ledgerCache.delete(rpcUrl);});
    }
    const latest=await cached.ledger;
    return authorizeInvocation({signer:keypair,validUntilLedgerSeq:Math.min(expiration,latest.sequence+20),invocation:entry.rootInvocation,networkPassphrase:passphrase,authV2:entry.credentials.type==='sorobanCredentialsAddressV2'});
  }};
}

function authorizationNonce(payload,payer){
  const tx=TransactionBuilder.fromXDR(payload.payload.transaction,Networks.TESTNET);
  const entries=tx.operations[0]?.auth||[];
  for(const entry of entries){
    const credential=entry.credentials;
    const address=credential.type==='sorobanCredentialsAddress'?credential.address:credential.type==='sorobanCredentialsAddressV2'?credential.addressV2:null;
    if(address&&Address.fromScAddress(address.address).toString()===payer)return `${payer}:${address.nonce.toString()}`;
  }
  throw new Error('Missing payer authorization nonce.');
}

/** Durable per-wallet reservations. An uncertain transaction remains reserved until
 * the exact signed envelope has a terminal result or its time bounds expire. */
export class SwarmBudgetGuard {
  constructor(store, cap) { this.store=store; this.cap=cap; this.entries=store.state.paymentReservations ||= {}; }
  tryReserve(id,payer,amount,balance) {
    if(!Number.isSafeInteger(amount)||amount<=0||!Number.isSafeInteger(balance))return null;
    const existing=this.entries[id];
    if(existing&&existing.state!=='released')return existing.payer===payer&&existing.amount===amount?existing:null;
    let reserved=0, spent=0;
    for(const entry of Object.values(this.entries))if(entry.payer===payer){
      if(['reserved','pending'].includes(entry.state))reserved+=entry.amount;
      if(entry.state==='settled'&&entry.updated>Date.now()-day)spent+=entry.amount;
    }
    if(amount+reserved>balance||amount+reserved+spent>this.cap)return null;
    const prior=existing?.hash?[...(existing.prior||[]),{hash:existing.hash,reason:existing.releaseReason}]:existing?.prior;
    const entry=this.entries[id]={id,payer,amount,state:'reserved',updated:Date.now(),...(prior&&{prior})};this.store.save();return entry;
  }
  mark(entry,state,extra={}){Object.assign(entry,extra,{state,updated:Date.now()});this.store.save();}
  release(entry){if(entry.state==='reserved'&&!entry.raw)this.mark(entry,'released');}
  summary(){return Object.values(this.entries).reduce((counts,item)=>(counts[item.state]=(counts[item.state]||0)+1,counts),{});}
}

/** Five concurrent requests across wallets; work on one payer stays serialized. */
export class ParallelX402Dispatcher {
  constructor(limit=5){this.limit=limit;this.active=0;this.waiters=[];this.wallets=new Map();}
  async acquire(){if(this.active>=this.limit)await new Promise(resolve=>this.waiters.push(resolve));else this.active++;}
  release(){const waiter=this.waiters.shift();if(waiter)waiter();else this.active--;}
  dispatchSubtask(payer,operation){
    const next=(this.wallets.get(payer)||Promise.resolve()).catch(()=>{}).then(async()=>{await this.acquire();try{return await operation();}finally{this.release();}});
    this.wallets.set(payer,next);next.finally(()=>{if(this.wallets.get(payer)===next)this.wallets.delete(payer);}).catch(()=>{});return next;
  }
}

export function makeStellarPayments(chain,store,origin,findJob,onExternalPayment,finance){
  const {config}=chain;
  const guard=new SwarmBudgetGuard(store,config.n8n.cap);
  const nonces=store.state.stellarPaymentNonces ||= {};
  const dispatcher=new ParallelX402Dispatcher();
  const rpcConfig={url:config.rpc};
  const signer=createEd25519Signer(chain.accounts.operator.keypair.secret(),network);
  const accepts={scheme:'exact',network,asset:chain.deployment.token,amount:String(BigInt(config.dataPrice)*10n),payTo:chain.accounts.index.address,maxTimeoutSeconds:120,extra:{areFeesSponsored:true}};
  const quote=job=>({x402Version:2,accepts:[accepts],resource:{url:`${job.external?config.siteOrigin||origin:origin}/api/data/${job.key}`,description:'Index demand dataset',mimeType:'application/json'}});
  const fail=reason=>({success:false,errorReason:reason});
  const walletFor=job=>job.external?store.state.participants?.[job.worker]?.address:chain.accounts[job.worker]?.address;
  const fingerprint=payload=>createHash('sha256').update(payload.payload.transaction).digest('hex');

  async function finish(entry,receipt){
    if(receipt)guard.mark(entry,'settled',{tx:receipt.transactionHash,block:receipt.blockNumber});
    if(!entry.tx||!Number.isSafeInteger(entry.block)||entry.block<=0)return fail('payment_requires_reconciliation');
    if(!entry.finalized){
      const job=findJob(entry.id);
      if(!job||(job.payment&&job.payment.tx!==entry.tx))return fail('payment_requires_reconciliation');
      finance?.spent(`x402:${entry.id}`,entry.amount);
      if(job.external){
        job.payment={tx:entry.tx,block:entry.block,amount:entry.amount,from:job.worker,to:'index'};
        // The callback persists the event before awaiting account refresh.
        const recorded=store.state.events.some(event=>event.type==='x402'&&event.job===entry.id&&event.tx===entry.tx);
        if(onExternalPayment&&!recorded)await onExternalPayment(job,job.payment);
      }
      entry.finalized=true;
      store.save();
    }
    await store.flush?.({requireWriter:true});
    return {success:true,network,transaction:entry.tx,payer:entry.payer};
  }
  async function release(entry,reason){
    if(reason)guard.mark(entry,'released',{raw:null,releaseReason:reason});
    else guard.release(entry);
    if(entry.state==='released'&&!entry.finalized){
      finance?.release(`x402:${entry.id}`);
      entry.finalized=true;
      store.save();
      await store.flush?.({requireWriter:true});
    }
  }
  async function reconcile(entry){
    if(entry.state==='settled')return finish(entry);
    if(!entry.raw||!entry.hash)return null;
    const outcome=await chain.inspectEnvelope(entry.hash,entry);
    if(outcome.status==='confirmed')return finish(entry,outcome.receipt);
    if(outcome.status==='failed'||outcome.status==='expired'){
      const reason=outcome.status==='failed'?'payment_reverted':'payment_expired';
      await release(entry,reason);
      return fail(reason);
    }
    if(outcome.status==='reconciliation-required'||Date.now()>=entry.expiresAt)return fail('payment_requires_reconciliation');
    // Retransmit the exact envelope only while it can still be included.
    try{await chain.withWallet('operator',()=>chain.sendExternal(entry.raw));}catch{
      // Submission success remains unknown until the next exact-hash lookup.
    }
    return fail('payment_confirmation_pending');
  }
  async function settle(job,payload,payer){
    if(!payload?.payload?.transaction||payload.resource?.url!==quote(job).resource.url)return fail('authorization_does_not_match_job');
    // Validate the committed dataset before beginning a charge.
    if(digest(job.premium)!==job.spec.datasetHash)return fail('dataset_verification_failed');
    const fingerprintValue=fingerprint(payload);
    const old=guard.entries[job.key];
    if(old&&old.state!=='released'){
      if(old.payer!==payer||old.fingerprint!==fingerprintValue)return fail('payment_already_reserved');
      const result=await reconcile(old);if(result)return result;
    }
    if(job.payment)return fail('payment_already_settled');
    if(job.status!=='assigned'||job.deadline<=Date.now()/1000)return fail('job_not_payable');
    const verifying=new FacilitatorScheme([signer],{rpcConfig});
    const verification=await verifying.verify(payload,accepts).catch(()=>null);
    if(!verification?.isValid||verification.payer!==payer)return fail(verification?.invalidReason||'invalid_or_unavailable_payment_verification');
    let nonce;
    try{nonce=authorizationNonce(payload,payer);}catch{return fail('invalid_payment_nonce');}
    if(nonces[nonce]&&nonces[nonce]!==job.key)return fail('authorization_already_used_for_another_job');
    const balance=await chain.balanceAddress(payer);
    if(job.status!=='assigned'||job.deadline<=Date.now()/1000)return fail('job_not_payable');
    if(job.external&&finance){
      try{await finance.reservePayment(job,config.dataPrice);}
      catch(error){return {...fail(error.message),status:error.status||402};}
    }
    if(job.status!=='assigned'||job.deadline<=Date.now()/1000){finance?.release(`x402:${job.key}`);return fail('job_not_payable');}
    const entry=guard.tryReserve(job.key,payer,config.dataPrice,balance);
    if(!entry){finance?.release(`x402:${job.key}`);return fail('wallet_or_daily_budget_exceeded');}
    guard.mark(entry,'reserved',{fingerprint:fingerprintValue,authorization:payload});
    nonces[nonce]=job.key;store.save();
    await store.flush?.();
    return chain.withWallet('operator',async()=>{
      try{await chain.requireWalletSequence('operator');}catch{return fail('payment_confirmation_pending');}
      const recordingSigner={...signer,signTransaction:async(...args)=>{
        const signed=await signer.signTransaction(...args);
        if(signed.signedTxXdr){
          const tx=TransactionBuilder.fromXDR(signed.signedTxXdr,Networks.TESTNET);
          guard.mark(entry,'pending',{...await chain.captureEnvelope(tx),hash:`0x${Buffer.from(tx.hash()).toString('hex')}`,raw:signed.signedTxXdr});
          await store.flush?.({requireWriter:true});
        }
        return signed;
      }};
      const facilitator=new FacilitatorScheme([recordingSigner],{rpcConfig});
      const result=await facilitator.settle(payload,accepts).catch(()=>null);
      if(entry.hash){
        const receipt=await chain.receiptFor(entry.hash).catch(()=>null);
        if(receipt?.status==='success')return finish(entry,receipt);
        if(receipt?.status==='reverted'){await release(entry,'payment_reverted');return fail('payment_reverted');}
        return fail('payment_confirmation_pending');
      }
      await release(entry);return fail(result?.errorReason||'payment_not_broadcast');
    });
  }
  async function serve(key,header){
    const job=findJob(key);
    if(!job?.paid||!job.worker)return {status:404,body:{error:'Dataset unavailable.'}};
    if(config.archiveMarket&&!job.payment)return {status:409,body:{error:'The legacy market is archived. New dataset purchases are disabled.'}};
    if(!header)return {status:402,headers:{'Payment-Required':encodePaymentRequiredHeader(quote(job))},body:{error:'Payment required.'}};
    let payload;try{payload=decodePaymentSignatureHeader(header);}catch{return {status:400,body:{error:'Invalid payment header.'}};}
    const payer=walletFor(job);if(!payer)return {status:403,body:{error:'No assigned wallet.'}};
    return dispatcher.dispatchSubtask(payer,async()=>{
      const result=await settle(job,payload,payer);
      if(!result.success)return {status:result.status||(result.errorReason.includes('pending')?503:402),body:{error:result.errorReason}};
      return {status:200,body:{records:job.premium},headers:{'Payment-Response':encodePaymentResponseHeader(result)}};
    });
  }
  async function retryFetch(url,options){let response;for(let i=0;i<3;i++){try{response=await fetch(url,{...options,signal:AbortSignal.timeout(25000),redirect:'error'});if(![429,503].includes(response.status))return response;}catch(error){if(i===2)throw error;}if(i<2)await delay(500*2**i+Math.floor(Math.random()*250));}return response;}
  async function purchase(job){
    const target=quote(job).resource.url;
    const initial=await retryFetch(target,{});if(initial?.status!==402)throw new Error('Index did not issue a Stellar x402 quote.');
    const required=decodePaymentRequiredHeader(initial.headers.get('payment-required'));const terms=required.accepts?.[0];
    if(required.accepts.length!==1||!terms||terms.network!==network||terms.amount!==accepts.amount||terms.payTo!==accepts.payTo||terms.asset!==accepts.asset||required.resource?.url!==target)throw new Error('Index quote violates the configured payment policy.');
    const previous=guard.entries[job.key];
    const expiredAuthorization=previous?.releaseReason==='payment_expired'&&job.authorization?.payload?.transaction&&
      fingerprint(job.authorization)===previous.fingerprint;
    if(!job.authorization||expiredAuthorization){
      const client=new x402Client()
        .register(network,new ClientScheme(createBoundedStellarSigner(chain.accounts[job.worker].keypair.secret(),config.rpc),rpcConfig))
        .setSpendControls({allowedAssets:[{network,asset:terms.asset,maxAmountPerPayment:terms.amount}]});
      job.authorization=await client.createPaymentPayload(required);
      store.save();
    }
    const paid=await retryFetch(target,{headers:{'Payment-Signature':encodePaymentSignatureHeader(job.authorization),'X-Idempotency-Key':job.key}});
    if(!paid?.ok)throw new Error('Stellar x402 payment pending or rejected; existing authorization retained.');
    const result=decodePaymentResponseHeader(paid.headers.get('payment-response'));const receipt=await chain.receiptFor(result.transaction);
    if(receipt?.status!=='success')throw new Error('Stellar x402 settlement not confirmed.');
    return {data:(await paid.json()).records,payment:{tx:receipt.transactionHash,block:Number(receipt.blockNumber),amount:config.dataPrice,from:job.worker,to:'index'}};
  }
  const needsReconciliation=entry=>entry.state==='reserved'||entry.state==='pending'||
    ['settled','released'].includes(entry.state)&&!entry.finalized;
  async function reconcilePending(){
    const entries=Object.values(guard.entries).filter(needsReconciliation).sort((a,b)=>(a.lastReconciliation||0)-(b.lastReconciliation||0)).slice(0,5);
    await Promise.allSettled(entries.map(entry=>dispatcher.dispatchSubtask(entry.payer,async()=>{
      if(guard.entries[entry.id]!==entry||!needsReconciliation(entry))return;
      try{
        if(entry.state==='released'||entry.state==='reserved'&&!entry.raw)await release(entry);
        else await reconcile(entry);
      }
      finally{entry.lastReconciliation=Date.now();store.save();}
    })));
  }
  return {serve,purchase,reconcilePending,budgetSummary:()=>({
    ...guard.summary(),pending:Object.values(guard.entries).filter(needsReconciliation).length,
  })};
}
