import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarket } from '../server/market.js';
import { agents } from '../server/config.js';
import { openStore } from '../server/storage.js';

test('wallet profiles refresh deposits made outside the marketplace and deduplicate concurrent reads', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = openStore(null);
  const neel = { id: 'neel-test', name: 'Neel', address: 'wallet-neel', registered: true };
  const newcomer = { id: 'new-test', name: 'New', address: 'wallet-new', registered: true };
  store.state.participants = { [neel.id]: neel };
  store.state.wallets[neel.id] = 0;
  const calls = [];
  let balance = 30_040_000_000;
  let fail = false;
  const chain = { config: {}, deployment: {}, accounts: Object.fromEntries(agents.map(agent => [agent.id, { address:agent.id }])),
    balance: async () => 0,
    balanceAddress: async address => {
      calls.push(address);
      if (fail) throw new Error('RPC unavailable');
      return address === neel.address ? balance : 1234567;
    },
  };
  const market = createMarket(chain, store, {});
  const [first, second] = await Promise.all([market.refreshProfile(neel), market.refreshProfile(neel)]);
  assert.equal(first.balance, balance);
  assert.equal(second.balance, balance);
  assert.equal(calls.length, 1);
  assert.equal(market.profile(neel.id).balance, balance);
  assert.equal((await market.refreshProfile(newcomer)).balance, 1234567);
  assert.equal(calls.length, 2);
  balance = 25_000_000;
  assert.equal((await market.refreshProfile(neel)).balance, 30_040_000_000);
  now += 15_001;
  await market.refreshMarketBalances();
  assert.equal((await market.refreshProfile(neel)).balance, balance);
  assert.equal(market.profile(neel.id).balance, balance);
  fail = true;
  await market.updateBalances([neel.id]);
  assert.equal(market.profile(neel.id).balance, balance);
});

test('directory refresh shares a bounded balance batch across concurrent spectators', async t => {
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const store = openStore(null);
  const registrations = Array.from({length:9}, (_,i)=>({ id:`new-${i}`, registered:true, address:`wallet-${i}` }));
  const reads = [];
  const chain = { config:{}, deployment:{}, accounts:Object.fromEntries(agents.map(agent=>[agent.id,{address:agent.id}])), balance:async()=>0,
    balanceAddress:async address=>{reads.push(address);return 1000;} };
  const market = createMarket(chain,store,{});
  const initial = await market.refreshDirectory(registrations);
  assert.equal(reads.length,4);
  assert.equal(initial.filter(agent=>agent.balance===1000).length,4);
  const next = await market.refreshDirectory(registrations);
  assert.equal(reads.length,4);
  assert.equal(next.filter(agent=>agent.balance===1000).length,4);
  now+=15001;
  const rotated=await market.refreshDirectory(registrations);
  assert.equal(reads.length,8);
  assert.equal(rotated.filter(agent=>agent.balance===1000).length,8);
});
