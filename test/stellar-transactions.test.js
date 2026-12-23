import test from 'node:test';
import assert from 'node:assert/strict';
import {Account,Asset,Keypair,Networks,Operation,TransactionBuilder} from '@stellar/stellar-sdk';
import {openStore} from '../server/storage.js';
import {createStellarTransactions} from '../server/stellar-transactions.js';

const operator=Keypair.random(), accountId=operator.publicKey();
const recipient=Keypair.random().publicKey();
const accounts={operator:{address:accountId,keypair:operator}};
const now=Math.floor(Date.now()/1000);
const hashOf=tx=>Buffer.from(tx.hash()).toString('hex');

function fixture() {
  const chain={sequence:5,latest:100,oldest:50,closeTime:now,receipts:new Map(),sent:[],checkpoint:null,builds:0};
  let store=openStore(null);
  chain.checkpoint=JSON.stringify(store.state);
  chain.flush=({requireWriter}={})=>{
    if(requireWriter)chain.checkpoint=JSON.stringify(store.state);
  };
  function open(){
    Object.assign(store.state,JSON.parse(chain.checkpoint));
    store.flush=(...args)=>chain.flush(...args);
    return createStellarTransactions(rpc,store,accounts,{wait:async()=>{}});
  }
  const rpc={
    async getAccount(source){return new Account(source,String(chain.sequence));},
    async getLatestLedger(){return {sequence:chain.latest,closeTime:chain.closeTime};},
    async getTransaction(hash){return chain.receipts.get(hash)||{
      status:'NOT_FOUND',latestLedger:chain.latest,oldestLedger:chain.oldest,latestLedgerCloseTime:chain.closeTime,
    };},
    async sendTransaction(tx){
      assert.ok(chain.checkpoint.includes(tx.toXDR()),'signed envelope must be durable before RPC sends');
      chain.sent.push(tx.toXDR());
      return chain.send(tx);
    },
  };
  chain.build=async source=>{
    const fee=String(100+chain.builds++);
    return new TransactionBuilder(await rpc.getAccount(source),{fee,networkPassphrase:Networks.TESTNET})
      .addOperation(Operation.payment({destination:recipient,asset:Asset.native(),amount:'0.0000001'}))
      .setTimebounds(0,chain.closeTime+120).build();
  };
  chain.confirm=(tx,status='SUCCESS')=>{
    chain.receipts.set(hashOf(tx),{status,ledger:++chain.latest,envelopeXdr:tx.toEnvelope()});
    chain.sequence=Number(tx.sequence);
  };
  const first=open();
  return {chain,first,restart(){store=openStore(null);return open();},get state(){return store.state;}};
}

test('timeout after a successful Stellar submit recovers the exact receipt without a replacement',async()=>{
  const {chain,first}=fixture();
  chain.send=tx=>{
    chain.confirm(tx);
    throw new Error('response timeout');
  };
  const result=await first.transact('payout','operator',chain.build);
  assert.equal(result.block,101);
  assert.equal((await first.transact('payout','operator',chain.build)).tx,result.tx);
  assert.equal(chain.builds,1);
  assert.equal(chain.sent.length,1);
});

test('restart and a sequence conflict preserve an unknown Stellar envelope',async()=>{
  const f=fixture(),{chain,first}=f;
  chain.send=async()=>({status:'TRY_AGAIN_LATER'});
  await assert.rejects(first.transact('payout','operator',chain.build),/awaiting confirmation/);
  const old=f.state.operations.payout;
  const restored=f.restart();
  const outcome=await Promise.allSettled([
    restored.transact('new-payout','operator',chain.build),
    restored.transact('payout','operator',chain.build),
  ]);
  assert.match(outcome[0].reason.message,/signed transaction awaiting ledger reconciliation/);
  assert.match(outcome[1].reason.message,/awaiting confirmation/);
  assert.equal(chain.builds,1);
  assert.deepEqual(chain.sent,[old.raw,old.raw]);
  chain.sequence++;
  chain.send=async()=>({status:'ERROR'});
  await assert.rejects(restored.transact('payout','operator',chain.build),/awaiting confirmation/);
  assert.equal(f.state.operations.payout.hash,old.hash);
});

test('an expired envelope is rebuilt only when Stellar history covers every possible inclusion ledger',async()=>{
  const f=fixture(),{chain,first}=f;
  chain.send=async()=>({status:'PENDING'});
  await assert.rejects(first.transact('payout','operator',chain.build),/awaiting confirmation/);
  const old=f.state.operations.payout;
  chain.oldest=104;
  chain.latest=120;
  chain.closeTime+=121;
  assert.equal((await first.inspectEnvelope(old.hash,old)).status,'reconciliation-required');
  await assert.rejects(first.transact('payout','operator',chain.build),/requires ledger reconciliation/);
  assert.equal(chain.builds,1);
  assert.equal(chain.sent.length,1);
  chain.oldest=100;
  chain.send=tx=>{chain.confirm(tx);return {status:'PENDING'};};
  const confirmed=await first.transact('payout','operator',chain.build);
  assert.notEqual(confirmed.tx,old.hash);
  assert.deepEqual(f.state.operations.payout.previous,[old.hash]);
  assert.equal(chain.builds,2);
  assert.equal(chain.sent.length,2);
});

test('a failed confirmation checkpoint recovers by exact hash after restart without rebroadcasting',async()=>{
  const f=fixture(),{chain,first}=f;
  const flush=chain.flush;
  chain.flush=(...args)=>{
    if(f.state.operations.payout?.status==='confirmed')throw new Error('checkpoint unavailable');
    return flush(...args);
  };
  chain.send=tx=>{chain.confirm(tx);return {status:'PENDING'};};
  await assert.rejects(first.transact('payout','operator',chain.build),/checkpoint unavailable/);
  chain.flush=flush;
  const restored=f.restart();
  const result=await restored.transact('payout','operator',chain.build);
  assert.equal(result.block,101);
  assert.equal(f.state.operations.payout.status,'confirmed');
  assert.equal(chain.sent.length,1);
  assert.equal(chain.builds,1);
});

test('an included failed Stellar transfer never reports success or creates a replacement',async()=>{
  const f=fixture(),{chain,first}=f;
  chain.send=tx=>{chain.confirm(tx,'FAILED');return {status:'PENDING'};};
  await assert.rejects(first.transact('payout','operator',chain.build),/transaction failed/);
  await assert.rejects(f.restart().transact('payout','operator',chain.build),/transaction failed/);
  assert.equal(chain.sent.length,1);
  assert.equal(chain.builds,1);
});
