import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair, Asset, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { openStore } from '../server/storage.js';
import { getConfig } from '../server/config.js';
import { createStellarChain } from '../server/stellar-chain.js';
import { SwarmBudgetGuard, ParallelX402Dispatcher, makeStellarPayments, createBoundedStellarSigner } from '../server/stellar-payments.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { digest } from '../server/work.js';

test('pending reservations survive reload, prevent overdrafts and cannot be released prematurely', () => {
  const store = openStore(null);
  const guard = new SwarmBudgetGuard(store, 100);
  const one = guard.tryReserve('one', 'wallet', 60, 100);
  assert.ok(one);
  assert.equal(guard.tryReserve('two', 'wallet', 41, 100), null);
  guard.mark(one, 'pending', { raw: 'signed-envelope' });
  const restored = new SwarmBudgetGuard(store, 100);
  restored.release(one);
  assert.equal(restored.summary().pending, 1);
  assert.equal(restored.tryReserve('two', 'wallet', 41, 100), null);
  restored.mark(one, 'settled');
  assert.equal(restored.tryReserve('two', 'wallet', 41, 100), null);
  assert.ok(restored.tryReserve('two', 'wallet', 40, 100));
});

test('dispatcher caps fan-out at five and serializes the same wallet', async () => {
  const dispatcher = new ParallelX402Dispatcher();
  let active = 0, peak = 0;
  const wallets = new Set();
  const result = await Promise.all(Array.from({ length: 20 }, (_, i) => {
    const wallet = String(i % 8);
    return dispatcher.dispatchSubtask(wallet, async () => {
      assert.equal(wallets.has(wallet), false);
      wallets.add(wallet); active++; peak = Math.max(peak, active);
      await delay(10);
      wallets.delete(wallet); active--;
      return i;
    });
  }));
  assert.equal(peak, 5);
  assert.equal(result.length, 20);
  assert.equal(dispatcher.active, 0);
});

test('reconciliation restores accounting and the job projection after paid x402 state was checkpointed alone', async () => {
  const store = openStore(null);
  const operator = Keypair.random();
  const index = Keypair.random();
  const job = { key: 'job-payment', external: true, paid: true, worker: 'agent' };
  const confirmed = { tx: 'ledger-settlement', block: 100, amount: 12, payer: 'wallet', state: 'settled', id: job.key };
  store.state.paymentReservations = { [job.key]: confirmed };
  let spent = 0, projections = 0, checkpoints = 0;
  store.flush = async () => { checkpoints++; };
  const chain = {
    config: { dataPrice: 12, n8n: { cap: 100 } },
    deployment: { token: 'test-token' },
    accounts: { operator: { keypair: operator }, index: { address: index.publicKey() } },
  };
  const payments = makeStellarPayments(chain, store, '', () => job, async (actual, payment) => {
    assert.equal(actual, job);
    assert.equal(payment.tx, confirmed.tx);
    projections++;
  }, { spent(id, amount) { assert.equal(id, `x402:${job.key}`); assert.equal(amount, confirmed.amount); spent++; } });
  assert.equal(payments.budgetSummary().pending, 1);
  await payments.reconcilePending();
  await payments.reconcilePending();
  assert.deepEqual(job.payment, { tx: confirmed.tx, block: confirmed.block, amount: confirmed.amount, from: 'agent', to: 'index' });
  assert.equal(spent, 1);
  assert.equal(projections, 1);
  assert.ok(checkpoints > 0);
});

test('x402 retains an unresolved signed charge and releases once the ledger proves non-inclusion', async () => {
  const store = openStore(null);
  const operator = Keypair.random();
  const index = Keypair.random();
  const job = { key: 'job-payment', external: true, paid: true, worker: 'agent' };
  const held = { hash: 'signed-payment', raw: 'persisted-envelope', amount: 12, payer: 'wallet',
    state: 'pending', id: job.key, firstLedger: 100, expiresAt: Date.now() - 1000 };
  store.state.paymentReservations = { [job.key]: held };
  let result = 'reconciliation-required', released = 0;
  const chain = {
    config: { dataPrice: 12, n8n: { cap: 100 } },
    deployment: { token: 'test-token' },
    accounts: { operator: { keypair: operator }, index: { address: index.publicKey() } },
    async inspectEnvelope(hash, envelope) {
      assert.equal(hash, held.hash);
      assert.equal(envelope.firstLedger, 100);
      return { status: result, receipt: null };
    },
    sendExternal() { assert.fail('An expired charge must never be broadcast.'); },
  };
  const payments = makeStellarPayments(chain, store, '', () => job, undefined, {
    release(id) { assert.equal(id, `x402:${job.key}`); released++; },
  });
  await payments.reconcilePending();
  assert.equal(held.state, 'pending');
  assert.equal(released, 0);
  result = 'expired';
  await payments.reconcilePending();
  await payments.reconcilePending();
  assert.equal(held.state, 'released');
  assert.equal(held.hash, 'signed-payment');
  assert.equal(released, 1);
  assert.equal(payments.budgetSummary().pending, 0);
});

test('Stellar MCP signs challenges with exactly 64 Ed25519 signature bytes', async () => {
  const key=Keypair.random();
  const {account}=readMcpConfig({SYNTRA_CHAIN_ID:'10000001',SYNTRA_AGENT_PRIVATE_KEY:key.secret()});
  const message='Syntra ownership challenge';
  const signature=await account.signMessage({message});
  assert.match(signature,/^0x[a-f0-9]{128}$/);
  assert.ok(key.verify(Buffer.from(message),Buffer.from(signature.slice(2),'hex')));
  assert.equal(Keypair.random().verify(Buffer.from(message),Buffer.from(signature.slice(2),'hex')),false);
});

test('live Stellar Testnet escrow, sponsored x402 and exact retry', { skip: process.env.STELLAR_LIVE_TEST !== '1', timeout: 300000 }, async () => {
  const config = getConfig({ RELAY_MODE:'stellar-testnet', STELLAR_OPERATOR_SECRET:Keypair.random().secret(),
    STELLAR_ASSET_CONTRACT:Asset.native().contractId(Networks.TESTNET), STELLAR_ASSET_SYMBOL:'XLM', STELLAR_FUND_DEMO:'1',
    STELLAR_DISPUTE_PANEL:Array.from({length:3},()=>Keypair.random().publicKey()).join(',') });
  const store = openStore(null);
  const chain = await createStellarChain(config, store);
  const job = { key: '0x'+'a'.repeat(64), status:'assigned', worker:'cipher', paid:true, premium:[{value:1}], deadline: Math.floor(Date.now()/1000)+600 };
  job.spec = { datasetHash: digest(job.premium) };
  const payments = makeStellarPayments(chain, store, 'https://example.com', key => key===job.key ? job : null);
  const quote = decodePaymentRequiredHeader((await payments.serve(job.key)).headers['Payment-Required']);
  const client = new x402Client().register('stellar:testnet', new ExactStellarScheme(createBoundedStellarSigner(chain.accounts.cipher.keypair.secret(),config.rpc),{url:config.rpc})).setSpendControls({allowedAssets:[{network:'stellar:testnet',asset:config.stellarAsset,maxAmountPerPayment:quote.accepts[0].amount}]});
  const payload = await client.createPaymentPayload(quote);
  const header = encodePaymentSignatureHeader(payload);
  const before = await chain.balance('index');
  const first = await payments.serve(job.key,header);
  assert.equal(first.status,200,JSON.stringify(first.body));
  const repeated = await payments.serve(job.key,header);
  assert.equal(repeated.status,200,JSON.stringify(repeated.body));
  assert.equal(repeated.headers['Payment-Response'],first.headers['Payment-Response']);
  assert.equal(await chain.balance('index'),before+config.dataPrice);
  const external=Keypair.random();
  const response=await fetch(`https://friendbot.stellar.org/?addr=${external.publicKey()}`);
  assert.ok(response.ok);
  const expires=Math.floor(Date.now()/1000)+300;
  const permit=await chain.enrollment(external.publicKey(),3,expires);
  const unsigned=await chain.prepareExternal(external.publicKey(),'escrow','enrollParticipant',[3,expires,permit]);
  const tx=TransactionBuilder.fromXDR(unsigned.xdr,Networks.TESTNET);
  tx.sign(Keypair.random());
  await assert.rejects(chain.validateExternal(tx.toXDR(),unsigned,external.publicKey()));
  const signed=TransactionBuilder.fromXDR(unsigned.xdr,Networks.TESTNET);
  signed.sign(external);
  const hash=await chain.validateExternal(signed.toXDR(),unsigned,external.publicKey());
  await chain.sendExternal(signed.toXDR());
  for(let i=0;i<30&&!(await chain.receiptFor(hash));i++)await delay(1000);
  assert.equal((await chain.receiptFor(hash))?.status,'success');
  assert.deepEqual(await chain.participant(external.publicKey()),{buyer:true,specialist:true,external:true,suspended:false});
  const key='0x'+'b'.repeat(64), proof='0x'+'c'.repeat(64);
  await chain.token('approve','atlas','approve',[chain.deployment.escrow,1000000n]);
  await chain.escrow('post','atlas','post',[key,proof,1000000n,BigInt(job.deadline)]);
  await chain.escrow('bid','cipher','bid',[key,500000n]);
  await chain.escrow('assign','atlas','assign',[key,chain.accounts.cipher.address,500000n]);
  await chain.escrow('offer','cipher','offerSwarm',[key,chain.accounts.bloom.address,100000n]);
  await chain.escrow('accept','bloom','acceptSwarm',[key]);
  await chain.escrow('shard','bloom','submitSwarm',[key,proof]);
  await chain.escrow('submit','cipher','submit',[key,proof]);
  await chain.escrow('settle','vera','settle',[key,proof]);
  assert.equal((await chain.job(key)).status,4);
});
