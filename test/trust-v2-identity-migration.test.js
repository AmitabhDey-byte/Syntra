import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertSeparateDatabases, migrateIdentity, planIdentityImport, summarizeExposure, legacyEscrow, trustEscrow, trustJournal, settlementAssetContract } from '../scripts/migrate-trust-v2-identity.js';

const user = (id, email) => ({ id, name:'Person', email, salt:'hash', password:'hash', created:'1500', auth_version:0 });
const sample = (users=[]) => ({ users, spectator_profiles:[], external_identities:[], recovery_keys:[], registered_agents:[], agent_policies:[], agent_owners:[] });
const legacy = { id:'stellar-testnet:legacy', escrow:legacyEscrow, version:'1', token:settlementAssetContract, protocol:'1' };
const trust = { id:trustJournal, escrow:trustEscrow, version:'2', token:settlementAssetContract, protocol:'1' };
const job = `0x${'a'.repeat(64)}`;
const exposure = {
  id:legacy.id, jobs:[{job,status:'submitted',external:true,buyer:'buyer',worker:'worker',price:100,bidders:['bidder']}],
  commitments:[{id:`post:${job}`,agent:'buyer',job,action:'post',amount:100,phase:'reserved',created:500,settledAt:null}],
  pending_actions:'0', uncertain_actions:'0', pending_x402:'0', pending_operator:'0', legacy_operation_hashes:[],
};

test('migration plans insert only unmatched identities and rejects an ID or email conflict',()=>{
  const a = user('a','a@example.test');
  const b = user('b','b@example.test');
  const planned = planIdentityImport(sample([a,b]),sample([a,user('c','c@example.test')]));
  assert.equal(planned.users.inserted,1);
  assert.equal(planned.users.alreadyPresent,1);
  assert.throws(()=>planIdentityImport(sample([a]),sample([{...a,password:'changed'}])),/record conflicts/);
  assert.throws(()=>planIdentityImport(sample([a]),sample([{...a,id:'different'}])),/unique identity conflicts/);
});

test('pooled and direct addresses of the same Neon database cannot be migrated into one another',()=>{
  const fixture = (host, user='fixture') => {
    const url=new URL(`postgresql://${host}.neon.tech/db`);
    url.username=user;
    url.password='test-only';
    return url.href;
  };
  assert.throws(()=>assertSeparateDatabases(fixture('example-pooler'),fixture('example','other')),/same Neon database/);
  assert.doesNotThrow(()=>assertSeparateDatabases(fixture('example'),fixture('another')));
});

test('exposure requires exact active reservations and no pending signed work or transfers',()=>{
  assert.deepEqual(summarizeExposure(exposure,'0').activeLiabilityAgentIds,['bidder','buyer','worker']);
  for (const field of ['pending_actions','uncertain_actions','pending_x402','pending_operator']) {
    assert.throws(()=>summarizeExposure({...exposure,[field]:'1'},'0'),/unresolved/);
  }
  assert.throws(()=>summarizeExposure(exposure,'1'),/unresolved/);
  assert.throws(()=>summarizeExposure({...exposure,commitments:[]},'0'),/lacks its buyer/);
});

test('identity migration reads consistent snapshots and only writes with explicit apply',async()=>{
  const sourceUser = user('a','a@example.test');
  const sourceRows=[[legacy],[{pending:'0'}],[exposure],...Object.values(sample([sourceUser]))];
  const targetRows=[[trust],[{pending:'0'}],...Object.values(sample([user('b','b@example.test')]))];
  function database(readRows) {
    const calls=[];
    return { calls, query:(sql,params)=>({sql,params}), transaction:async(queries,options)=>{
      calls.push({queries,options});
      if(calls.length===1) return readRows;
      return [];
    } };
  }
  const source = database(sourceRows), target = database(targetRows);
  const preview = await migrateIdentity(source,target);
  assert.equal(preview.identity.users.inserted,1);
  assert.equal(preview.activeJobs,1);
  assert.equal(source.calls.length,1);
  assert.equal(target.calls.length,1);
  assert.equal(source.calls[0].options.readOnly,true);
  assert.equal(source.calls[0].options.isolationLevel,'RepeatableRead');
  const applySource = database(sourceRows), applyTarget = database(targetRows);
  assert.equal((await migrateIdentity(applySource,applyTarget,{apply:true})).mode,'applied');
  assert.equal(applySource.calls.length,1);
  assert.equal(applyTarget.calls.length,2);
  const transaction = applyTarget.calls[1];
  assert.equal(transaction.options.isolationLevel,'Serializable');
  assert.match(transaction.queries[0].sql,/^LOCK TABLE/);
  assert.match(transaction.queries[1].sql,/market_journals/);
  assert.equal(transaction.queries.filter(({sql})=>sql.startsWith('INSERT INTO')).length,7);
  assert(transaction.queries.filter(({sql})=>sql.startsWith('INSERT INTO')).every(({sql})=>sql.includes('ON CONFLICT DO NOTHING')));
  assert(transaction.queries.every(({sql})=>!/^\s*(UPDATE|DELETE)\b/i.test(sql)));
  assert(!transaction.queries.some(({sql})=>/INSERT INTO.*(?:market_journals|sessions|wallet_transfers)/i.test(sql)));

  const swapped = database([[legacy],[{pending:'0'}],...Object.values(sample())]);
  await assert.rejects(migrateIdentity(database(sourceRows),swapped,{apply:true}),/Destination escrow journal identity mismatch/);
  assert.equal(swapped.calls.length,1);

  const oldHash='b'.repeat(64);
  const oldSource=[[legacy],[{pending:'0'}],[{...exposure,legacy_operation_hashes:[`0x${oldHash}`]}],...Object.values(sample([sourceUser]))];
  const verified=[];
  const oldTarget = database(targetRows);
  await assert.rejects(migrateIdentity(database(oldSource),oldTarget,{apply:true,verifyOperatorReceipt:async()=>false}),/operatorTransactions":1/);
  assert.equal(oldTarget.calls.length,0);
  await migrateIdentity(database(oldSource),database(targetRows),{verifyOperatorReceipt:async hash=>{verified.push(hash);return true;}});
  assert.deepEqual(verified,[oldHash]);
});
