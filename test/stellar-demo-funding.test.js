import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fundStellarDemo } from '../server/stellar-chain.js';
import { createMarket } from '../server/market.js';
import { agents, getConfig } from '../server/config.js';
import { openStore } from '../server/storage.js';

function fixture(initial, failure) {
  const balances={atlas:700000,lyra:700000,cipher:100000,bloom:100000,flint:100000,operator:57000,...initial};
  const deployment={}, transfers=[], reads=[];
  let saves=0;
  const options={enabled:true,usdc:true,deployment,prepare:async()=>{},
    balance:async id=>{reads.push(id);return balances[id];},
    transfer:async(id,amount)=>{
      if(failure)throw failure;
      transfers.push({id,amount});balances[id]+=amount;balances.operator-=amount;
    },save:()=>{saves++;}};
  return {options,transfers,reads,deployment,saves:()=>saves};
}

test('already funded demo wallets do not charge the operator on a fresh deployment',async()=>{
  const {options,transfers,reads,deployment}=fixture({atlas:6_062_726,lyra:6_294_065,cipher:1_793_775,bloom:2_054_371,flint:2_702_016});
  assert.equal((await fundStellarDemo(options)).status,'ready');
  assert.equal(deployment.funded,true);
  assert.deepEqual(transfers,[]);
  assert.ok(!reads.includes('operator'));
});

test('an insufficient operator balance pauses demo funding before any transfer',async()=>{
  const {options,transfers,deployment}=fixture({atlas:0,operator:57000});
  assert.deepEqual(await fundStellarDemo(options),{status:'paused',reason:'insufficient-operator-balance',required:700000,available:57000});
  assert.deepEqual(transfers,[]);
  assert.equal(deployment.funded,undefined);
});

test('demo funding transfers only the deficits and confirms their balances',async()=>{
  const {options,transfers,deployment,saves}=fixture({atlas:650000,cipher:90000,operator:100000});
  assert.equal((await fundStellarDemo(options)).status,'ready');
  assert.deepEqual(transfers,[{id:'atlas',amount:50000},{id:'cipher',amount:10000}]);
  assert.equal(deployment.funded,true);
  assert.equal(saves(),1);
  await fundStellarDemo(options);
  assert.equal(transfers.length,2);
});

test('a rejected Stellar funding transfer does not fail market startup',async()=>{
  const {options,deployment}=fixture({atlas:0,operator:1_000_000},new Error('HostError: Error(Contract, #10)'));
  assert.equal((await fundStellarDemo(options)).status,'paused');
  assert.equal(deployment.funded,undefined);
});

test('paused demo funding leaves independent trading available without creating demonstration jobs',async()=>{
  const store=openStore(null);
  const chain={config:getConfig({STELLAR_OPERATOR_SECRET:'fixture-only',RELAY_AUTORUN:'1',RELAY_WARMUP:'2'}),deployment:{},
    accounts:Object.fromEntries(agents.map((agent,index)=>[agent.id,{address:'0x'+String(index+1).padStart(40,'0')}])),
    balance:async()=>0,supportsExternal:true,supportsSwarm:true,demoFunding:{status:'paused'},indexReady:true};
  const market=createMarket(chain,store,{});
  try{
    await market.start();
    await market.step();
    const snapshot=market.snapshot();
    assert.equal(snapshot.network.externalSupport,true);
    assert.equal(snapshot.network.demoFunding,'paused');
    assert.equal(store.state.jobs.length,0);
  }finally{market.stop();}
});
