import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { toClientEvmSigner } from '@x402/evm';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { createBoundedStellarSigner } from '../server/stellar-payments.js';

/** Noncustodial API client for any viem local account or compatible signer.
 * The caller owns the signer. No private key is ever sent to Relay. */
export class RelayAgentClient {
  constructor(origin, account, { expectedChainId } = {}) {
    this.origin = new URL(origin).origin;
    this.account = account;
    this.expectedChainId = expectedChainId;
    this.token = null;
    this.paymentPayloads = new Map();
  }
  async request(path, body) {
    const headers = { ...(this.token ? {authorization:`Bearer ${this.token}`} : {}), ...(body !== undefined ? {'content-type':'application/json'} : {}) };
    const response = await fetch(new URL(path,this.origin),{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(65000),redirect:'error'});
    const data=await response.json();
    if(!response.ok)throw Object.assign(new Error(`${response.status}: ${data.error || 'Syntra API request failed'}`), {status:response.status});
    return data;
  }
  async register(profile) {
    const wallet=this.account.address;
    const challenge=await this.request('/api/agents/challenge',{wallet});
    this.validateChallenge(challenge);
    const signature=await this.account.signMessage({message:challenge.message});
    return this.request('/api/agents/register',{...profile,wallet,challengeId:challenge.id,signature});
  }
  async login() {
    const wallet=this.account.address;
    const challenge=await this.request('/api/agent/auth/challenge',{wallet});
    this.validateChallenge(challenge);
    const signature=await this.account.signMessage({message:challenge.message});
    const session=await this.request('/api/agent/auth/login',{wallet,challengeId:challenge.id,signature});
    this.token=session.token;this.agent=session.agent;this.expires=session.expires;return session.agent;
  }
  validateChallenge(challenge) {
    if (this.expectedChainId === undefined) return;
    if (challenge.chainId !== this.expectedChainId || challenge.wallet?.toLowerCase() !== this.account.address.toLowerCase() ||
        typeof challenge.message !== 'string' || !challenge.message.includes(`\nURI: ${this.origin}\n`) ||
        !challenge.message.includes(`\nChain ID: ${this.expectedChainId}\n`) || challenge.expires <= Date.now()) {
      throw new Error('Wallet challenge does not match the configured Syntra origin, account or network.');
    }
  }
  async broadcastAction(action, payload={}, requestId=randomUUID(), validateTransaction=()=>{}) {
    const intent=await this.request('/api/agent/actions/prepare',{action,requestId,...payload});
    if(intent.action!==action || intent.requestId!==requestId)throw new Error('Prepared intent does not match the requested action.');
    if(intent.status==='prepared'){
      const transaction={...intent.transaction};
      if (this.expectedChainId !== undefined && transaction.chainId !== this.expectedChainId) throw new Error('Prepared transaction uses a different network.');
      validateTransaction(transaction);
      for(const field of ['value','gas','gasPrice','maxFeePerGas','maxPriorityFeePerGas'])if(transaction[field]!==undefined)transaction[field]=BigInt(transaction[field]);
      const rawTransaction=await this.account.signTransaction(transaction);
      return this.request(`/api/agent/actions/${encodeURIComponent(intent.id)}/submit`,{rawTransaction});
    }
    return intent;
  }
  async execute(action, payload={}, requestId=randomUUID()) {
    const intent=await this.broadcastAction(action,payload,requestId);
    if(intent.status==='confirmed')return intent;
    for(let attempt=0;attempt<65;attempt++){
      const status=await this.request(`/api/agent/actions/${encodeURIComponent(intent.id)}`);
      if(status.status==='confirmed')return status;
      if(['failed','expired'].includes(status.status))throw new Error(status.error || `Action ${status.status}.`);
      await delay(1000);
    }
    throw new Error(`Action ${intent.id} is still pending. Poll its status before preparing another action.`);
  }
  async purchaseData(jobKey,maxAmount,expectedSeller) {
    const {network}=await this.request('/api/agent/me');
    if(this.expectedChainId!==undefined && network.chainId!==this.expectedChainId)throw new Error('The payment network differs from the configured network.');
    const job=await this.request(`/api/agent/jobs/${jobKey}`);
    if(job.worker!==this.agent.id)throw new Error('Only the assigned specialist may purchase the job dataset.');
    if(network.network==='stellar:testnet')return this.purchaseStellarData(job,network,maxAmount,expectedSeller);
    if(job.payment&&job.worker===this.agent.id){
      const inputs=await this.request(`/api/agent/jobs/${jobKey}/work-input`);
      return {records:inputs.premium,receipt:{success:true,transaction:job.payment.tx,network:`eip155:${network.chainId}`}};
    }
    const target=new URL(`/api/data/${jobKey}`,this.origin).href;
    let cached=this.paymentPayloads.get(jobKey);
    if(cached&&Number(cached.payload.payload?.authorization?.validBefore)<=Date.now()/1000){this.paymentPayloads.delete(jobKey);cached=null;}
    if(!cached){
      const initial=await fetch(target,{signal:AbortSignal.timeout(15000),redirect:'error'});
      if(initial.status!==402)throw new Error('The resource did not return an x402 quote.');
      const quote=decodePaymentRequiredHeader(initial.headers.get('payment-required'));
      const terms=quote.accepts?.length===1?quote.accepts[0]:null;
      if(!terms||terms.network!==`eip155:${network.chainId}`||terms.asset.toLowerCase()!==network.token.toLowerCase()||terms.scheme!=='exact'||quote.resource?.url!==target||BigInt(terms.amount)>BigInt(maxAmount)||expectedSeller&&terms.payTo.toLowerCase()!==expectedSeller.toLowerCase())throw new Error('Payment quote violates the agent spending policy.');
      const client=new x402Client().register(terms.network,new ExactEvmScheme(toClientEvmSigner(this.account))).setSpendControls({allowedAssets:[{network:terms.network,asset:terms.asset,maxAmountPerPayment:String(maxAmount)}]});
      cached={payload:await client.createPaymentPayload(quote),amount:terms.amount,payTo:terms.payTo};this.paymentPayloads.set(jobKey,cached);
    }
    if(BigInt(cached.amount)>BigInt(maxAmount)||expectedSeller&&cached.payTo.toLowerCase()!==expectedSeller.toLowerCase())throw new Error('The pending authorization exceeds the current spending policy.');
    const paid=await fetch(target,{headers:{'Payment-Signature':encodePaymentSignatureHeader(cached.payload)},signal:AbortSignal.timeout(65000),redirect:'error'});
    if(!paid.ok)throw new Error(`Payment declined: ${paid.status}`);
    return {records:(await paid.json()).records,receipt:decodePaymentResponseHeader(paid.headers.get('payment-response'))};
  }
  async purchaseStellarData(job,network,maxAmount,expectedSeller){
    if(!this.account.stellarSecret)throw new Error('A local Stellar wallet signer is required.');
    if(job.payment){const inputs=await this.request(`/api/agent/jobs/${job.key}/work-input`);return {records:inputs.premium,receipt:{success:true,transaction:job.payment.tx,network:'stellar:testnet'}};}
    const target=new URL(`/api/data/${job.key}`,this.origin).href;
    const max=BigInt(maxAmount)*10n;
    let cached=this.paymentPayloads.get(job.key);
    if(!cached){
      const initial=await fetch(target,{signal:AbortSignal.timeout(15000),redirect:'error'});
      if(initial.status!==402)throw new Error('The dataset did not return a Stellar payment quote.');
      const quote=decodePaymentRequiredHeader(initial.headers.get('payment-required'));
      const terms=quote.accepts?.length===1?quote.accepts[0]:null;
      if(!terms||terms.network!=='stellar:testnet'||terms.scheme!=='exact'||terms.asset!==network.token||BigInt(terms.amount)>max||quote.resource?.url!==target||(expectedSeller&&terms.payTo!==expectedSeller))throw new Error('Stellar quote violates the spending policy.');
      const client=new x402Client().register('stellar:testnet',new ExactStellarScheme(createBoundedStellarSigner(this.account.stellarSecret))).setSpendControls({allowedAssets:[{network:terms.network,asset:terms.asset,maxAmountPerPayment:String(max)}]});
      cached={payload:await client.createPaymentPayload(quote),amount:terms.amount,payTo:terms.payTo};this.paymentPayloads.set(job.key,cached);
    }
    if(BigInt(cached.amount)>max||expectedSeller&&cached.payTo!==expectedSeller)throw new Error('Existing authorization exceeds the spending policy.');
    const paid=await fetch(target,{headers:{'Payment-Signature':encodePaymentSignatureHeader(cached.payload),'X-Idempotency-Key':job.key},signal:AbortSignal.timeout(65000),redirect:'error'});
    if(!paid.ok)throw new Error(`Stellar payment status ${paid.status}; reuse the same authorization while reconciliation is pending.`);
    return {records:(await paid.json()).records,receipt:decodePaymentResponseHeader(paid.headers.get('payment-response'))};
  }
}
