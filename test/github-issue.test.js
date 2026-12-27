import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { digest } from '../server/work.js';
import { validateSoftwareSubmission } from '../server/software-tasks.js';
import { parseIssue, prepareIssue, publishIssue, stellarReceipts, verifyDelivery } from '../scripts/github-issue.js';

const issue='https://github.com/example/calculator/issues/1';
const commit='a'.repeat(40);
const source='function add(a,b){return a-b;}';
const correct='function add(a,b){return a+b;}';
const criteria={paths:['src/add.js'],language:'javascript',description:'Correct the addition of both positive and negative integers.',acceptanceCriteria:[
  {kind:'function',path:'src/add.js',function:'add',args:[2,3],expected:5},
  {kind:'manual',description:'Verify that the function implements general addition.'},
],hiddenAcceptanceCriteria:[{kind:'function',path:'src/add.js',function:'add',args:[8,-3],expected:5},{kind:'function',path:'src/add.js',function:'add',args:[11,2],expected:13}]};

function fixture() {
  const calls=[];
  const request=(method,path,input)=>{
    calls.push({method,path,input});
    if(path==='repos/example/calculator')return {private:false,full_name:'example/calculator',default_branch:'main'};
    if(path.endsWith('/issues/1'))return {state:'open',title:'Addition is broken'};
    if(path.includes('/contents/src/add.js'))return {type:'file',encoding:'base64',size:Buffer.byteLength(source),content:Buffer.from(source).toString('base64')};
    if(path.includes('/commits/'))return {sha:commit,commit:{tree:{sha:'b'.repeat(40)}}};
    if(path.includes('/git/trees/')&&method==='GET')return {truncated:false,tree:[{path:'src/add.js',type:'blob',mode:'100644'}]};
    if(path.includes('/pulls?'))return [];
    if(path.includes('/matching-refs/'))return [];
    if(path.endsWith('/git/trees'))return {sha:'c'.repeat(40)};
    if(path.endsWith('/git/commits'))return {sha:'d'.repeat(40)};
    if(path.endsWith('/git/refs'))return {ref:input.ref};
    if(path.endsWith('/pulls')&&method==='POST')return {html_url:'https://github.com/example/calculator/pull/2'};
    throw Error('Unexpected fixture request: '+method+' '+path);
  };
  return {request,calls};
}

function record(plan,code,status='settled') {
  const {hiddenAcceptanceCriteria,...spec}=plan.spec;
  const output={files:{'src/add.js':code}};
  const proof=digest(output);
  return {key:plan.job,buyer:plan.buyer,worker:'fixture-specialist',price:180000,spec,hiddenAcceptanceCriteria,output,proof,status,
    transactions:{settle:'0x'+'e'.repeat(64)},review:{proof},verification:{passed:true}};
}

test('issue preparation pins source, requires a failing regression and commits hidden cases',async()=>{
  const f=fixture(),plan=await prepareIssue(issue,criteria,f.request);
  assert.equal(plan.baseCommit,commit);
  assert.equal(plan.baseline[0].passed,false);
  assert.equal(plan.specHash,digest(plan.spec));
  assert.throws(()=>validateSoftwareSubmission(plan.spec,{files:{'src/add.js':correct,'unrelated.js':'function x(){}'}}),/exact pinned/);
  assert.throws(()=>validateSoftwareSubmission(plan.spec,{files:{'src/add.js':source}}),/exact pinned/);
  assert.deepEqual(validateSoftwareSubmission(plan.spec,{files:{'src/add.js':correct}}),{'src/add.js':correct});
  assert.match(plan.spec.description,/Base commit: a{40}/);
  assert.throws(()=>parseIssue('https://github.com.evil.test/example/calculator/issues/1'));
  await assert.rejects(prepareIssue(issue,{...criteria,paths:['.github/workflows/deploy.js']},f.request),/standalone|existing/);
  await assert.rejects(prepareIssue(issue,{...criteria,acceptanceCriteria:[{...criteria.acceptanceCriteria[0],expected:-1},criteria.acceptanceCriteria[1]]},f.request),/must fail/);
});

test('issue PR is blocked for incomplete work or unconfirmed payment and contains the exact settled files',async()=>{
  const f=fixture();
  const plan={...await prepareIssue(issue,criteria,f.request),job:'0x'+'1'.repeat(64),buyer:'fixture-buyer'};
  const receiptCheck=async()=>({escrow:'fixture-escrow'});
  const partial='function add(a,b){return 5;}';
  await assert.rejects(verifyDelivery(plan,record(plan,partial)),/failed the committed checks/);
  await assert.rejects(publishIssue(plan,record(plan,correct,'submitted'),f.request,receiptCheck),/confirmed Stellar settlement/);
  assert.equal(f.calls.filter(call=>call.method==='POST').length,0);
  const result=await publishIssue(plan,record(plan,correct),f.request,receiptCheck);
  assert.match(result.html_url,/pull\/2$/);
  const realTree=f.calls.find(call=>call.path.endsWith('/git/trees')&&call.method==='POST').input;
  assert.equal(realTree.tree.find(file=>file.path==='src/add.js').content,correct);
  const regression=JSON.parse(realTree.tree.find(file=>file.path===plan.regressionPath).content);
  assert.equal(regression.criteria.length,1);
  assert.deepEqual(regression.criteria[0].args,[2,3]);
  const body=f.calls.find(call=>call.path.endsWith('/pulls')&&call.method==='POST').input.body;
  assert.match(body,/\| c1 \| FAIL \| PASS \|/);
  assert.match(body,/all 2 committed hidden checks/);
  assert.doesNotMatch(body,/11,2|8,-3/);
});

test('public Stellar receipt verification binds settlement to original specification, price and committed proof',async()=>{
  const buyer=Keypair.random().publicKey(),worker=Keypair.random().publicKey(),vera=Keypair.random().publicKey();
  const escrow=Address.contract(Buffer.alloc(32,42)).toString();
  const proof={job:'0x'+'1'.repeat(64),specHash:'0x'+'2'.repeat(64),proof:'0x'+'3'.repeat(64),budget:200000,price:180000,deadline:1800000000,escrow,transactions:{}};
  const bytes=value=>xdr.ScVal.scvBytes(Buffer.from(value.slice(2),'hex'));
  const address=value=>new Address(value).toScVal();
  const integer=value=>nativeToScVal(BigInt(value),{type:'i128'});
  const calls={post:[buyer,bytes(proof.job),bytes(proof.specHash),integer(proof.budget),nativeToScVal(BigInt(proof.deadline),{type:'u64'})],
    assign:[buyer,bytes(proof.job),address(worker),integer(proof.price)],submit:[worker,bytes(proof.job),bytes(proof.proof)],settle:[vera,bytes(proof.job),bytes(proof.proof)]};
  const receipts=new Map();
  for(const [action,[actor,...args]] of Object.entries(calls)){
    const tx=new TransactionBuilder(new Account(actor,'1'),{fee:'100',networkPassphrase:Networks.TESTNET})
      .addOperation(Operation.invokeHostFunction({func:xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({contractAddress:new Address(escrow).toScAddress(),functionName:action,args:[address(actor),...args]}))})).setTimeout(90).build();
    const hash=Buffer.from(tx.hash()).toString('hex');
    proof.transactions[action]='0x'+hash;
    receipts.set(hash,{successful:true,hash,envelope_xdr:tx.toXDR(),ledger:100});
  }
  const fetcher=async url=>Response.json(receipts.get(url.split('/').at(-1)));
  assert.equal((await stellarReceipts(proof,fetcher)).escrow,escrow);
  await assert.rejects(stellarReceipts({...proof,price:190000},fetcher),/does not bind/);
  await assert.rejects(stellarReceipts({...proof,proof:'0x'+'4'.repeat(64)},fetcher),/does not bind/);
});
