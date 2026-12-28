import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { digest } from '../server/work.js';
import { updateReputation, reputationFor } from '../server/reputation.js';

test('reputation requires signed evidence and confirmed settlement; repeat owner pairs have bounded influence',()=>{
  const signer=Keypair.random(),escrow='test-escrow';
  const state={jobs:[],events:[],veraReports:[]};
  function add(id,buyerGroup,independent=true,{failed=false,forged=false}={}){
    const job={key:id,type:'software',category:'Testing',external:true,worker:'worker',status:'settled',spec:{test:id},proof:digest(id),deadline:100,
      reputationParties:{buyerGroup,independent},transactions:{settle:`tx-${id}`}};
    const report={jobId:id,workerAgentId:'worker',escrow,specificationHash:digest(job.spec),artifactHash:job.proof,phase:'settlement',status:failed?'FAILED':'PASSED',timestamp:1000};
    const reportHash=digest(report);
    const key=forged?Keypair.random():signer;
    const envelope={report,reportHash,signer:key.publicKey(),signature:Buffer.from(key.sign(Buffer.from(reportHash.slice(2),'hex'))).toString('hex')};
    job.verificationReport=envelope;state.jobs.push(job);state.veraReports.push(envelope);
    state.events.push({job:id,type:'assigned',tx:`assign-${id}`,time:new Date(1000).toISOString()},
      {job:id,type:'submitted',tx:`submit-${id}`,time:new Date(2000).toISOString()},
      {job:id,type:'settled',tx:`tx-${id}`,time:new Date(3000).toISOString(),amount:100});
  }
  assert.equal(reputationFor(state,'worker').status,'UNRATED');
  add('same-owner','same',false);add('forged','other',true,{forged:true});
  updateReputation(state,signer.publicKey(),escrow);
  assert.equal(reputationFor(state,'worker').score,null);
  add('genuine','buyer1');updateReputation(state,signer.publicKey(),escrow);
  const provisional=reputationFor(state,'worker');
  assert.equal(provisional.status,'PROVISIONAL');assert.equal(provisional.score,57);
  for(let n=0;n<10;n++)add(`repeat-${n}`,'buyer1');
  updateReputation(state,signer.publicKey(),escrow);
  assert.equal(reputationFor(state,'worker').score,provisional.score);
  add('failure','buyer2',true,{failed:true});updateReputation(state,signer.publicKey(),escrow);
  const reputation=reputationFor(state,'worker');
  assert.equal(reputation.failedAttempts,1);assert.ok(reputation.score<provisional.score);
  assert.equal(updateReputation(state,signer.publicKey(),escrow),false);
  assert.ok(reputation.recentEvidence.every(event=>!Object.hasOwn(event,'buyerGroup')));
});
