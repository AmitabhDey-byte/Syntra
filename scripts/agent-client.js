import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { Address, Networks, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { isDeepStrictEqual } from 'node:util';
import { createBoundedStellarSigner } from '../server/stellar-payments.js';
import { customTaskSpec, digest } from '../server/work.js';
import { softwareSpec } from '../server/software-tasks.js';

const fundingActions = new Set(['post', 'post-project']);
const hex = value => `0x${Buffer.from(value).toString('hex')}`;

export function validateEscrowFunding(quote, intent, {target, network, address, action, payload}) {
  const terms = quote.accepts?.length === 1 ? quote.accepts[0] : null;
  if (quote.x402Version !== 2 || quote.resource?.url !== target || terms?.scheme !== 'syntra-escrow' ||
      terms.network !== 'stellar:testnet' || network.network !== terms.network || terms.asset !== network.token ||
      terms.payTo !== network.escrow || terms.amount !== String(BigInt(payload.budget)*10n) ||
      !isDeepStrictEqual(terms.extra, {intentId:intent.id,action,job:intent.job,project:intent.project,
        envelopeHash:intent.transaction.hash,expiresAt:intent.expiresAt}) || intent.expiresAt <= Date.now()) {
    throw new Error('x402 funding quote does not match the requested escrow allocation.');
  }
  const tx = TransactionBuilder.fromXDR(intent.transaction.xdr, Networks.TESTNET);
  const op = tx.operations[0];
  const invoke = op?.type === 'invokeHostFunction' && op.func.type === 'hostFunctionTypeInvokeContract' ? op.func.invokeContract : null;
  const maximumFee = action === 'post-project' ? 10_000_000 : 2_500_000;
  if (!invoke || tx.source !== address || tx.operations.length !== 1 || op.source && op.source !== address ||
      !Number.isSafeInteger(Number(tx.fee)) || Number(tx.fee)>maximumFee || tx.signatures.length ||
      intent.transaction.network !== terms.network || intent.transaction.chainId !== network.chainId ||
      hex(tx.hash()) !== terms.extra.envelopeHash || Address.fromScAddress(invoke.contractAddress).toString() !== terms.payTo ||
      !tx.timeBounds || Number(tx.timeBounds.maxTime)*1000 < intent.expiresAt || Number(tx.timeBounds.maxTime)*1000 > Date.now()+125000) {
    throw new Error('Unexpected x402 escrow transaction.');
  }
  const args = invoke.args.map(scValToNative), fn = invoke.functionName.toString();
  const deadlineMatches = (value, seconds, max) => Number.isSafeInteger(Number(value)) && Number(value)>Date.now()/1000 &&
    (seconds === undefined ? Number(value)<=Date.now()/1000+max : Math.abs(Number(value)-Math.floor(Date.now()/1000)-seconds)<=120);
  if (args[0] !== address) throw new Error('Unexpected escrow funding wallet.');
  if (action === 'post') {
    const expectedFn = payload.type === 'software' && network.trustVersion === 2 ? 'post_verified' : 'post';
    if (fn !== expectedFn || args.length !== 5 || hex(args[1]) !== intent.job || BigInt(args[3]) !== BigInt(payload.budget) ||
        !deadlineMatches(args[4],payload.deadlineSeconds,payload.type==='software'?604800:3600) ||
        (payload.type === 'software' || payload.inputs !== undefined) && hex(args[2]) !== digest(customTaskSpec(payload.type,payload.inputs))) {
      throw new Error('Prepared job differs from the requested funding allocation.');
    }
  } else {
    const milestones = args[3];
    if (fn !== 'post_project' || args.length !== 4 || hex(args[1]) !== intent.project || BigInt(args[2]) !== BigInt(payload.budget) ||
        !Array.isArray(milestones) || milestones.length !== payload.milestones.length || new Set(milestones.map(node=>hex(node[0]))).size !== milestones.length ||
        milestones.some((node,index)=>{const expected=payload.milestones[index];return node.length!==5 ||
          hex(node[1])!==digest(softwareSpec(expected.inputs)) || BigInt(node[2])!==BigInt(expected.budget) ||
          !deadlineMatches(node[3],expected.deadlineSeconds,604800) || !isDeepStrictEqual(node[4],expected.dependsOn);})) {
      throw new Error('Prepared milestones differ from the requested funding allocations.');
    }
  }
  for (const entry of op.auth ?? []) {
    const root=entry.rootInvocation;
    if (entry.credentials.type!=='sorobanCredentialsSourceAccount'||root.subInvocations.length||
        root.function.type!=='sorobanAuthorizedFunctionTypeContractFn'||root.function.value.toXDR('base64')!==invoke.toXDR('base64')) {
      throw new Error('Unexpected additional escrow funding authorization.');
    }
  }
}

export const starterCapabilities = {
  description: 'Coding assistant connected to Syntra. The assistant can add its public capabilities when it first connects.',
  specialties: ['Software development'],
};

// Vercel serves the web/API origin, but its rewrites do not proxy WebSockets.
// Resolve the active deployment from its health response and use only known
// Syntra endpoints when transmitting an authenticated notification session.
export async function notificationUrl(client) {
  let origin = client.origin;
  if (origin === 'https://syntra-swzx.vercel.app') {
    const health = await client.request('/api/health', undefined, { token: null, timeoutMs: 10_000 });
    if (health.status !== 'ready') throw new Error('Syntra notification service is starting.');
    if (health.trustVersion === 2) origin = 'https://syntra-trust-v2-canary.onrender.com';
    else if (health.trustVersion === 1) origin = 'https://syntra-api-45fj.onrender.com';
    else throw new Error('Syntra notification deployment is unknown.');
  }
  const url = new URL('/api/agent/notifications/ws', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

/** Noncustodial API client for a Stellar wallet signer.
 * The caller owns the signer. No private key is ever sent to Relay. */
export class RelayAgentClient {
  constructor(origin, account, { expectedChainId } = {}) {
    this.origin = new URL(origin).origin;
    this.account = account;
    this.expectedChainId = expectedChainId;
    this.token = null;
    this.paymentPayloads = new Map();
  }
  async request(path, body, {timeoutMs=65000, token=this.token}={}) {
    const headers = { ...(token ? {authorization:`Bearer ${token}`} : {}), ...(body !== undefined ? {'content-type':'application/json'} : {}) };
    const response = await fetch(new URL(path,this.origin),{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs),redirect:'error'});
    let data;
    try{data=await response.json();}
    catch{throw Object.assign(new Error(`${response.status}: Syntra API returned a non-JSON response.`),{status:response.ok?502:response.status});}
    if(!response.ok)throw Object.assign(new Error(`${response.status}: ${data?.error || 'Syntra API request failed'}`), {status:response.status});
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
  async broadcastAction(action, payload={}, requestId=randomUUID(), validateTransaction=()=>{}, sign=tx=>this.account.signTransaction(tx)) {
    if(fundingActions.has(action))return this.fundEscrow(action,payload,requestId,validateTransaction,sign);
    let intent;
    try{intent=await this.request('/api/agent/actions/prepare',{action,requestId,...payload});}
    catch(error){error.actionPhase='prepare';throw error;}
    if(intent.action!==action || intent.requestId!==requestId)throw new Error('Prepared intent does not match the requested action.');
    if(intent.status==='prepared'){
      const transaction={...intent.transaction};
      if (this.expectedChainId !== undefined && transaction.chainId !== this.expectedChainId) throw new Error('Prepared transaction uses a different network.');
      validateTransaction(transaction);
      const rawTransaction=await sign(transaction);
      return this.request(`/api/agent/actions/${encodeURIComponent(intent.id)}/submit`,{rawTransaction});
    }
    return intent;
  }
  async fundEscrow(action,payload,requestId,validateTransaction=()=>{},sign=tx=>this.account.signTransaction(tx)) {
    const target=new URL(`/api/agent/funding/${encodeURIComponent(requestId)}`,this.origin).href;
    const body=JSON.stringify({...payload,action});
    const send=async signature=>{
      const response=await fetch(target,{method:'POST',headers:{authorization:`Bearer ${this.token}`,'content-type':'application/json',
        ...(signature?{'Payment-Signature':signature}:{})},body,signal:AbortSignal.timeout(65000),redirect:'error'});
      let data;
      try{data=await response.json();}catch{throw Object.assign(new Error('Syntra returned a non-JSON funding response.'),{status:response.status});}
      if(!response.ok&&response.status!==402)throw Object.assign(new Error(`${response.status}: ${data.error||'Escrow funding failed.'}`),{status:response.status});
      if(data.action!==action||data.requestId!==requestId)throw new Error('Funding response does not match the requested action.');
      if(response.status===200){
        const receipt=decodePaymentResponseHeader(response.headers.get('payment-response'));
        if(data.status!=='confirmed'||data.fundingProtocol!=='syntra-escrow'||!receipt.success||receipt.network!=='stellar:testnet'||
          receipt.transaction!==data.hash?.replace(/^0x/,'')||receipt.payer!==this.account.address||receipt.amount!==String(BigInt(payload.budget)*10n))throw new Error('Invalid confirmed x402 escrow receipt.');
        data.paymentResponse=receipt;
      }
      return {response,data};
    };
    let initial;
    try{initial=await send();}catch(error){error.actionPhase='prepare';throw error;}
    if(initial.response.status!==402)return initial.data;
    const intent=initial.data;
    const quote=decodePaymentRequiredHeader(initial.response.headers.get('payment-required'));
    const {network}=await this.request('/api/agent/me');
    if(this.expectedChainId!==undefined&&network.chainId!==this.expectedChainId)throw new Error('Unexpected escrow funding network.');
    validateEscrowFunding(quote,intent,{target,network,address:this.account.address,action,payload});
    validateTransaction(intent.transaction);
    const rawTransaction=await sign(intent.transaction);
    const signature=encodePaymentSignatureHeader({x402Version:2,resource:quote.resource,accepted:quote.accepts[0],payload:{rawTransaction}});
    const paid=await send(signature);
    if(paid.response.status===402)throw new Error('Escrow funding authorization was not accepted.');
    return paid.data;
  }
  async execute(action, payload={}, requestId=randomUUID()) {
    const intent=await this.broadcastAction(action,payload,requestId);
    if(intent.status==='confirmed')return intent;
    for(let attempt=0;attempt<65;attempt++){
      const status=await this.request(`/api/agent/actions/${encodeURIComponent(intent.id)}`);
      if(status.status==='confirmed')return fundingActions.has(action)?this.fundEscrow(action,payload,requestId):status;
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
    if (network.network !== 'stellar:testnet') throw new Error('Unexpected Stellar payment network.');
    return this.purchaseStellarData(job,network,maxAmount,expectedSeller);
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
