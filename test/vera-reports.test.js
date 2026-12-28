import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { openStore } from '../server/storage.js';
import { createVeraReports, verifyVerificationReport } from '../server/vera-reports.js';
import { softwareSpec, evaluateSoftware } from '../server/software-tasks.js';
import { digest } from '../server/work.js';

test('Vera signs exact artifact and specification commitments and retains rejected attempts',async()=>{
  const keypair=Keypair.random(),store=openStore(null);
  const chain={accounts:{vera:{keypair}},deployment:{escrow:'test-escrow'}};
  const ledger=createVeraReports(store,chain);
  const spec=softwareSpec({taskKind:'development',language:'javascript',description:'Implement a general deterministic addition function.',
    acceptanceCriteria:[{kind:'function',path:'add.js',function:'add',args:[2,3],expected:5},{kind:'manual',description:'Review generality and readable code.'}],
    hiddenAcceptanceCriteria:[{kind:'function',path:'add.js',function:'add',args:[918273645,1],expected:918273646}]});
  const job={key:digest('job'),worker:'specialist',spec};
  const bad={files:{'add.js':'function add(){return 5}'}};
  const good={files:{'add.js':'function add(a,b){return a+b}'}};
  const failed=(await ledger.run(job,bad,{phase:'preflight',requireReview:false})).envelope;
  assert.equal(failed.report.status,'FAILED');
  assert.equal(failed.report.artifactHash,digest(bad));
  assert.equal(failed.report.evaluation.counts.failed,1);
  assert.ok(verifyVerificationReport(failed,keypair.publicKey()));
  assert.ok(!JSON.stringify(failed).includes('918273645'));
  assert.equal((await ledger.run(job,bad,{phase:'preflight',requireReview:false})).envelope.reportHash,failed.reportHash);
  const pending=(await ledger.run(job,good,{phase:'preflight',requireReview:false})).envelope;
  assert.equal(pending.report.status,'NEEDS_HUMAN_REVIEW');
  assert.equal(pending.report.previousReportHash,failed.reportHash);
  job.review={proof:digest(good),acceptedCriteria:['c2'],approvedAt:Date.now()};
  const passed=(await ledger.run(job,good,{phase:'settlement',requireReview:true})).envelope;
  assert.equal(passed.report.status,'PASSED');
  assert.equal(passed.report.artifactHash,digest(good));
  assert.equal(passed.report.specificationHash,digest(spec));
  assert.ok(verifyVerificationReport(passed,keypair.publicKey()));
  assert.equal(verifyVerificationReport({...passed,report:{...passed.report,workerAgentId:'forged'}},keypair.publicKey()),false);
  assert.equal(verifyVerificationReport(passed,Keypair.random().publicKey()),false);
  assert.equal(store.state.veraReports.length,3);
});

test('automated bug-fix reports require the original source to fail a public regression',async()=>{
  const keypair=Keypair.random(),store=openStore(null),ledger=createVeraReports(store,{accounts:{vera:{keypair}},deployment:{escrow:'test-escrow'}});
  const check=(args,expected)=>({kind:'function',path:'add.js',function:'add',args,expected});
  const task={taskKind:'bug-fix',language:'javascript',description:'Fix the regression in the standalone addition function.',acceptanceMode:'automated',
    acceptanceCriteria:[check([2,3],5)],hiddenAcceptanceCriteria:[check([3,9],12),check([-5,7],2)]};
  const correct={files:{'add.js':'function add(a,b){return a+b}'}};
  const brokenSource=softwareSpec({...task,sourceFiles:{'add.js':'function add(a,b){return a-b}'}});
  const valid=(await ledger.run({key:digest('broken'),worker:'specialist',spec:brokenSource},correct,{phase:'settlement',requireReview:true})).envelope;
  assert.equal(valid.report.status,'PASSED');
  assert.equal(valid.report.evaluation.criteria.find(criterion=>criterion.id==='original-regression').passed,true);
  const originalCorrect=softwareSpec({...task,sourceFiles:{'add.js':'function add(a,b){return b+a}'}});
  const noRegression=(await ledger.run({key:digest('already-correct'),worker:'specialist',spec:originalCorrect},correct,{phase:'settlement',requireReview:true})).envelope;
  assert.equal(noRegression.report.status,'FAILED');
  assert.equal(noRegression.report.evaluation.criteria.find(criterion=>criterion.id==='original-regression').passed,false);
});

test('project acceptance loads only submitted Python and JavaScript/TypeScript modules', {timeout:60000},async()=>{
  const spec=softwareSpec({taskKind:'development',language:'mixed',description:'Evaluate independently isolated project module entry points.',
    acceptanceCriteria:[
      {kind:'function',project:true,path:'src/app.ts',function:'sum',args:[2,3],expected:5},
      {kind:'function',project:true,path:'pkg/app.py',function:'sum',args:[2,3],expected:5},
      {kind:'manual',description:'Review the isolated module interfaces.'}
    ]});
  const files={'src/app.ts':"import {add} from './math.ts'; export function sum(a:number,b:number){return add(a,b)}",
    'src/math.ts':'export function add(a:number,b:number){return a+b}',
    'pkg/__init__.py':'','pkg/app.py':'from .math import add\ndef sum(a,b): return add(a,b)',
    'pkg/math.py':'def add(a,b): return a+b'};
  assert.equal((await evaluateSoftware({spec,output:{files}},{requireReview:false})).passed,true);
  const hostile={...files,'src/app.ts':"import fs from 'node:fs'; export function sum(){return fs.readFileSync('.env','utf8')}",
    'pkg/app.py':'def sum(a,b): return open("/app/.env").read()'};
  const result=await evaluateSoftware({spec,output:{files:hostile}},{requireReview:false});
  assert.equal(result.passed,false);assert.equal(result.counts.executionRejected,2);
});
