import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { RelayAgentClient, validateEscrowFunding } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { startStellarApp } from '../test-support/stellar-app.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test('x402 escrow authorization is actor-, amount-, envelope- and request-bound and settles once', {timeout:90000}, async t=>{
  const app=await startStellarApp({SYNTRA_TEST_TRUST_V2:'1'});t.after(app.close);
  async function register(name){
    const account=readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret()}).account;
    const client=new RelayAgentClient(app.origin,account,{expectedChainId:10000001});
    await client.register({name,description:'Isolated x402 escrow test wallet.',specialties:['JavaScript']});
    await client.login();await client.execute('enroll',{roles:['buyer']},`enroll-${name}`);return client;
  }
  const buyer=await register('FundingBuyer'),other=await register('FundingOther');
  const requestId='funding-initial-job', target=`${app.origin}/api/agent/funding/${requestId}`;
  const payload={type:'dedupe',budget:100000,deadlineSeconds:600}, body={action:'post',...payload};
  const send=(data=body,signature,token=buyer.token,id=requestId)=>fetch(`${app.origin}/api/agent/funding/${id}`,{
    method:'POST',headers:{...(token?{authorization:`Bearer ${token}`}:{ }),'content-type':'application/json',
      ...(signature?{'payment-signature':signature}:{})},body:JSON.stringify(data)});
  assert.equal((await send(body,undefined,null)).status,401);
  await buyer.execute('approve',{amount:payload.budget},'funding-allowance');
  const {agent:before,network}=await buyer.request('/api/agent/me');
  assert.equal((await send({...body,budget:1_000_000_000},undefined,buyer.token,'over-budget-quote')).status,422);
  const initial=await send();assert.equal(initial.status,402);
  const intent=await initial.json(),quote=decodePaymentRequiredHeader(initial.headers.get('payment-required'));
  assert.equal(initial.headers.get('payment-response'),null);
  assert.equal(quote.accepts[0].amount,'1000000');
  assert.equal(quote.accepts[0].payTo,network.escrow);
  const context={target,network,address:buyer.account.address,action:'post',payload};
  validateEscrowFunding(quote,intent,context);
  assert.throws(()=>validateEscrowFunding({...quote,accepts:[{...quote.accepts[0],amount:'1'}]},intent,context),/quote/);
  assert.throws(()=>validateEscrowFunding(quote,{...intent,transaction:{...intent.transaction,hash:`0x${'0'.repeat(64)}`}},context),/quote/);
  assert.equal((await buyer.request('/api/agent/financial')).usage.reserved,payload.budget);
  const second=await send();assert.equal(second.status,402);assert.equal((await second.json()).id,intent.id);
  const rawTransaction=await buyer.account.signTransaction(intent.transaction);
  const payment={x402Version:2,resource:quote.resource,accepted:quote.accepts[0],payload:{rawTransaction}};
  const encode=value=>encodePaymentSignatureHeader(value);
  for(const accepted of [{...payment.accepted,amount:'1'},{...payment.accepted,payTo:other.account.address},
    {...payment.accepted,extra:{...payment.accepted.extra,envelopeHash:`0x${'0'.repeat(64)}`}}]){
    assert.equal((await send(body,encode({...payment,accepted}))).status,422);
  }
  assert.equal((await send(body,encode(payment),other.token)).status,422);
  assert.equal((await send({...body,budget:10_000},encode(payment))).status,409);
  const wrongSigner=TransactionBuilder.fromXDR(intent.transaction.xdr,Networks.TESTNET);
  wrongSigner.sign(Keypair.fromSecret(other.account.stellarSecret));
  assert.equal((await send(body,encode({...payment,payload:{rawTransaction:wrongSigner.toXDR()}}))).status,422);
  assert.equal((await buyer.request(`/api/agent/actions/${encodeURIComponent(intent.id)}`)).status,'prepared');
  assert.equal((await buyer.request('/api/agent/me')).agent.balance,before.balance);
  const duplicates=await Promise.all([send(body,encode(payment)),send(body,encode(payment))]);
  assert.ok(duplicates.every(response=>[200,202].includes(response.status)));
  for(const response of duplicates)if(response.status===202)assert.equal(response.headers.get('payment-response'),null);
  let receipt,confirmed;
  for(let attempt=0;attempt<50;attempt++){
    const response=await send();
    if(response.status===200){receipt=decodePaymentResponseHeader(response.headers.get('payment-response'));confirmed=await response.json();break;}
    assert.equal(response.status,202);await delay(300);
  }
  assert.equal(confirmed?.fundingProtocol,'syntra-escrow');
  assert.equal(receipt.transaction,confirmed.hash.slice(2));assert.equal(receipt.amount,'1000000');
  const replay=await send(body,encode(payment));assert.equal(replay.status,200);
  assert.deepEqual(decodePaymentResponseHeader(replay.headers.get('payment-response')),receipt);
  const job=await buyer.request(`/api/agent/jobs/${intent.job}`);
  assert.equal(job.fundingProtocol,'syntra-escrow');assert.equal(job.transactions.post,confirmed.hash);
  assert.equal((await buyer.request('/api/agent/me')).agent.balance,before.balance-payload.budget);
  assert.equal((await buyer.request('/api/agent/financial')).usage.reserved,payload.budget);
  const actions=(await buyer.request('/api/agent/actions')).items;
  assert.equal(actions.filter(action=>action.action==='post'&&action.status==='confirmed').length,1);

  // A remote MCP client signs locally and recovers the same confirmed x402
  // receipt using the protocol-specific funding tool.
  await other.execute('approve',{amount:5000},'remote-funding-allowance');
  const remote=new Client({name:'remote-x402-test',version:'1.0.0'});
  await remote.connect(new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`),{requestInit:{headers:{Authorization:`Bearer ${other.token}`}}}));
  t.after(()=>remote.close());
  async function tool(name,args){const result=await remote.callTool({name,arguments:args});assert.equal(result.isError,undefined,result.content[0].text);return JSON.parse(result.content[0].text);}
  const remoteId='remote-x402-fund';
  const remoteIntent=await tool('prepare_post_job',{requestId:remoteId,type:'dedupe',budget:5000,deadlineSeconds:600});
  assert.equal(remoteIntent.httpStatus,402);
  const remoteQuote=decodePaymentRequiredHeader(remoteIntent.paymentRequired);
  const remoteAuthorization=encode({x402Version:2,resource:remoteQuote.resource,accepted:remoteQuote.accepts[0],payload:{rawTransaction:await other.account.signTransaction(remoteIntent.transaction)}});
  const fundingRequest=remoteIntent.fundingRequest;
  let remoteResult=await tool('submit_funding',{requestId:remoteId,fundingRequest,paymentSignature:remoteAuthorization});
  for(let attempt=0;attempt<35&&remoteResult.httpStatus!==200;attempt++){
    await delay(300);remoteResult=await tool('submit_funding',{requestId:remoteId,fundingRequest});
  }
  assert.equal(remoteResult.httpStatus,200);assert.equal(remoteResult.fundingProtocol,'syntra-escrow');
  assert.equal(decodePaymentResponseHeader(remoteResult.paymentResponse).amount,'50000');
});
