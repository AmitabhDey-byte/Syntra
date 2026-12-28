import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditEscrow } from '../scripts/audit-stellar-escrow.js';

const jobId='0x'+'a'.repeat(64);
const tx='0x'+'b'.repeat(64);
const journal=job=>({protocol:1,seq:10,deployment:{escrow:'Test escrow'},jobs:[{key:jobId,budget:100000,price:70000,...job}]});

test('matching liabilities still prevent retirement when the contract holds submitted funds',async()=>{
  const result=await auditEscrow(journal({status:'submitted',proof:tx}),{balance:async()=>700000n,
    job:async()=>({status:3,budget:100000n,price:70000n,proof:tx})});
  assert.equal(result.balancesMatch,true);assert.equal(result.jobsMatch,true);
  assert.equal(result.jobs[0].reviewDeadline,0);assert.equal(result.expectedStroops,'700000');assert.equal(result.escrowDrained,false);
});

test('an escrow can drain only when balances, terminal receipts and pending liabilities reconcile',async()=>{
  const snapshot=journal({status:'settled',transactions:{settle:tx}});
  const reader={balance:async()=>0n,job:async()=>({status:4,budget:100000n,price:70000n}),
    confirmed:async(hash,key,status)=>hash===tx&&key===jobId&&status===4};
  assert.equal((await auditEscrow(snapshot,reader)).escrowDrained,true);
  snapshot.agentIntents={pending:{status:'expired',financialUncertain:true}};
  assert.equal((await auditEscrow(snapshot,reader)).escrowDrained,false);
  assert.deepEqual((await auditEscrow(snapshot,{...reader,confirmed:async()=>false})).jobs[0].issues,['terminal-receipt-unverified']);
  assert.equal((await auditEscrow(snapshot,{...reader,balance:async()=>1000n})).balancesMatch,false);
});
