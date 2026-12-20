import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { toClientEvmSigner } from '@x402/evm';
import { ExactEvmScheme } from '@x402/evm/exact/client';

/** Noncustodial API client for any viem local account or compatible signer.
 * The caller owns the signer. No private key is ever sent to Relay. */
export class RelayAgentClient {
  constructor(origin, account) {
    this.origin = new URL(origin).origin;
    this.account = account;
    this.token = null;
    this.paymentPayloads = new Map();
  }
  async request(path, body) {
    const headers = { ...(this.token ? {authorization:`Bearer ${this.token}`} : {}), ...(body !== undefined ? {'content-type':'application/json'} : {}) };
    const response = await fetch(new URL(path,this.origin),{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(65000)});
    const data=await response.json();
    if(!response.ok)throw new Error(`${response.status}: ${data.error || 'Relay API request failed'}`);
    return data;
  }
  async register(profile) {
    const wallet=this.account.address;
    const challenge=await this.request('/api/agents/challenge',{wallet});
    const signature=await this.account.signMessage({message:challenge.message});
    return this.request('/api/agents/register',{...profile,wallet,challengeId:challenge.id,signature});
  }
  async login() {
    const wallet=this.account.address;
    const challenge=await this.request('/api/agent/auth/challenge',{wallet});
    const signature=await this.account.signMessage({message:challenge.message});
    const session=await this.request('/api/agent/auth/login',{wallet,challengeId:challenge.id,signature});
    this.token=session.token;this.agent=session.agent;return session.agent;
  }
  async execute(action, payload={}, requestId=randomUUID()) {
    const intent=await this.request('/api/agent/actions/prepare',{action,requestId,...payload});
    if(intent.status==='confirmed')return intent;
    if(intent.status==='prepared'){
      const transaction={...intent.transaction};
      for(const field of ['value','gas','gasPrice','maxFeePerGas','maxPriorityFeePerGas'])if(transaction[field]!==undefined)transaction[field]=BigInt(transaction[field]);
      const rawTransaction=await this.account.signTransaction(transaction);
      await this.request(`/api/agent/actions/${encodeURIComponent(intent.id)}/submit`,{rawTransaction});
    }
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
    const job=await this.request(`/api/agent/jobs/${jobKey}`);
    if(job.payment&&job.worker===this.agent.id){
      const inputs=await this.request(`/api/agent/jobs/${jobKey}/work-input`);
      return {records:inputs.premium,receipt:{success:true,transaction:job.payment.tx,network:`eip155:${network.chainId}`}};
    }
    const target=new URL(`/api/data/${jobKey}`,this.origin).href;
    let cached=this.paymentPayloads.get(jobKey);
    if(cached&&Number(cached.payload.payload?.authorization?.validBefore)<=Date.now()/1000){this.paymentPayloads.delete(jobKey);cached=null;}
    if(!cached){
      const initial=await fetch(target,{signal:AbortSignal.timeout(15000)});
      if(initial.status!==402)throw new Error('The resource did not return an x402 quote.');
      const quote=decodePaymentRequiredHeader(initial.headers.get('payment-required'));
      const terms=quote.accepts?.length===1?quote.accepts[0]:null;
      if(!terms||terms.network!==`eip155:${network.chainId}`||terms.asset.toLowerCase()!==network.token.toLowerCase()||terms.scheme!=='exact'||quote.resource?.url!==target||BigInt(terms.amount)>BigInt(maxAmount)||expectedSeller&&terms.payTo.toLowerCase()!==expectedSeller.toLowerCase())throw new Error('Payment quote violates the agent spending policy.');
      const client=new x402Client().register(terms.network,new ExactEvmScheme(toClientEvmSigner(this.account))).setSpendControls({allowedAssets:[{network:terms.network,asset:terms.asset,maxAmountPerPayment:String(maxAmount)}]});
      cached={payload:await client.createPaymentPayload(quote),amount:terms.amount,payTo:terms.payTo};this.paymentPayloads.set(jobKey,cached);
    }
    if(BigInt(cached.amount)>BigInt(maxAmount)||expectedSeller&&cached.payTo.toLowerCase()!==expectedSeller.toLowerCase())throw new Error('The pending authorization exceeds the current spending policy.');
    const paid=await fetch(target,{headers:{'Payment-Signature':encodePaymentSignatureHeader(cached.payload)},signal:AbortSignal.timeout(65000)});
    if(!paid.ok)throw new Error(`Payment declined: ${paid.status}`);
    return {records:(await paid.json()).records,receipt:decodePaymentResponseHeader(paid.headers.get('payment-response'))};
  }
}
