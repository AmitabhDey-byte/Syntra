import { test } from 'node:test';
import assert from 'node:assert/strict';
import { softwareSpec, evaluateSoftware, validateSoftwareSubmission, validateAutomatedSoftwareAdmission } from '../server/software-tasks.js';
import { digest, makeTask } from '../server/work.js';
import { skillMatches } from '../server/matching.js';

const spec=softwareSpec({taskKind:'development',language:'mixed',description:'Implement addition in JavaScript and Python.',
  acceptanceCriteria:[
    {kind:'function',path:'calc.js',function:'add',args:[2,3],expected:5},
    {kind:'function',path:'calc.py',function:'add',args:[2,3],expected:5},
    {kind:'contains',path:'README.md',value:'Usage'},
    {kind:'manual',description:'Review code readability and integration with the repository.'},
  ]});

test('software templates use isolated Python and JavaScript acceptance checks and committed manual review', {timeout:60000}, async()=>{
  const job={spec,proof:'proof',output:{files:{'calc.js':'function add(a,b){return a+b}','calc.py':'def add(a,b):\n return a+b','README.md':'# Usage'}}};
  assert.equal((await evaluateSoftware(job,{requireReview:false})).passed,true);
  assert.equal((await evaluateSoftware(job)).passed,false);
  job.review={proof:'different',acceptedCriteria:['c4']};
  assert.equal((await evaluateSoftware(job)).passed,false);
  job.review={proof:'proof',acceptedCriteria:['c4']};
  assert.equal((await evaluateSoftware(job)).passed,true);
  job.output.files['calc.py']='def add(a,b):\n return a-b';
  assert.equal((await evaluateSoftware(job)).passed,false);
});

test('sandboxed code cannot read host files and runaway JavaScript is terminated', {timeout:30000}, async()=>{
  const restricted=softwareSpec({taskKind:'testing',language:'mixed',description:'Verify Python and JavaScript runtime isolation.',
    acceptanceCriteria:[
      {kind:'function',path:'bad.py',function:'read',args:[],expected:'secret'},
      {kind:'function',path:'bad.js',function:'loop',args:[],expected:1},
      {kind:'manual',description:'Confirm the isolated runtime blocked host access and runaway execution.'}
    ]});
  const result=await evaluateSoftware({spec:restricted,proof:'p',review:{proof:'p',acceptedCriteria:['c3']},output:{files:{'bad.py':'def read():\n return open("/app/.env").read()','bad.js':'function loop(){while(true){}}'}}});
  assert.equal(result.passed,false);
  assert.ok(result.criteria.filter(item=>item.kind!=='manual').every(item=>!item.passed));
  const bypass={...restricted,language:'javascript',acceptanceCriteria:[restricted.acceptanceCriteria[1],restricted.acceptanceCriteria[2]]};
  assert.equal((await evaluateSoftware({spec:bypass,output:{files:{'bad.js':'return 1;'}}})).passed,false);
  assert.throws(()=>softwareSpec({...restricted,sourceFiles:{'../secret':'x'}}));
  assert.ok(skillMatches({specialties:['Python','JavaScript']},{type:'software',title:'Fix calculator',category:'Software development',spec:restricted})>0);
  assert.equal(skillMatches({specialties:['Python']},{type:'software',title:'Fix calculator',category:'Software development',spec:restricted}),0);
  assert.ok(Array.from({length:12},(_,index)=>makeTask(index+1,{local:true})).every(job=>job.type!=='software'));
});

test('hidden acceptance criteria are committed in the spec and enforced without leaking to the worker', async()=>{
  const spec=softwareSpec({taskKind:'development',language:'javascript',description:'Implement addition with hidden edge-case checks.',
    acceptanceCriteria:[
      {kind:'function',path:'calc.js',function:'add',args:[2,3],expected:5},
      {kind:'manual',description:'Review code quality and integration with the repository.'}
    ],
    hiddenAcceptanceCriteria:[
      {kind:'function',path:'calc.js',function:'add',args:[-7,7],expected:0},
      {kind:'function',path:'calc.js',function:'add',args:[1000000,1],expected:1000001}
    ]});
  assert.equal(spec.hiddenAcceptanceCriteria.length,2);
  const hardcoded={spec,proof:'proof',review:{proof:'proof',acceptedCriteria:['c2']},
    output:{files:{'calc.js':'function add(a,b){return a===2&&b===3?5:0}'}}};
  const rejected=await evaluateSoftware(hardcoded);
  assert.equal(rejected.passed,false);
  assert.equal(rejected.criteria.length,2);
  assert.equal(rejected.hiddenCriteriaCount,2);
  const correct={...hardcoded,output:{files:{'calc.js':'function add(a,b){return a+b}'}}};
  assert.equal((await evaluateSoftware(correct)).passed,true);
  const {hiddenAcceptanceCriteria,...workerSpec}=spec;
  assert.equal(workerSpec.hiddenAcceptanceCriteria,undefined);
  assert.notEqual(JSON.stringify(spec),JSON.stringify(workerSpec));
});

test('software publication still requires an automated check alongside the visible manual criterion',()=>{
  assert.throws(()=>softwareSpec({taskKind:'documentation',language:'javascript',description:'Document how to call the example function.',
    acceptanceCriteria:[{kind:'manual',description:'Review the documentation.'}]}),/automated criterion/i);
});

const automaticInput={taskKind:'development',language:'javascript',description:'Implement a deterministic addition function.',acceptanceMode:'automated',
  acceptanceCriteria:[{kind:'function',path:'calc.js',function:'add',args:[2,3],expected:5}],
  hiddenAcceptanceCriteria:[{kind:'function',path:'calc.js',function:'add',args:[-3,4],expected:1},
    {kind:'function',path:'calc.js',function:'add',args:[13,2],expected:15}]};

test('lead delegation is committed, requires independent verified files, and only runs on Trust V2',()=>{
  const other={kind:'function',path:'multiply.js',function:'multiply',args:[2,3],expected:6};
  const input={...automaticInput,acceptanceCriteria:[...automaticInput.acceptanceCriteria,other],
    hiddenAcceptanceCriteria:[...automaticInput.hiddenAcceptanceCriteria,{...other,args:[1,0],expected:0},{...other,args:[-2,4],expected:-8}]};
  const normal=softwareSpec(input), lead=softwareSpec({...input,delegation:'lead'});
  assert.equal(lead.delegation,'lead');
  assert.equal(normal.delegation,undefined);
  assert.notEqual(digest(lead),digest(normal));
  assert.throws(()=>validateAutomatedSoftwareAdmission(lead,600000,false),/Trust V2/);
  assert.doesNotThrow(()=>validateAutomatedSoftwareAdmission(lead,600000,true));
  for(const invalid of [{...automaticInput,delegation:'lead'},{...input,delegation:'unbounded'},
    {...input,delegation:'lead',sourceFiles:{'calc.js':'private code'}}, {...input,delegation:'lead',acceptanceMode:'manual'}])
    assert.throws(()=>softwareSpec(invalid),/Lead delegation|manual review/i);
});

test('larger lead jobs evaluate multiple bounded verifier batches without increasing ordinary job limits',async()=>{
  const checks=Array.from({length:3},(_,index)=>({kind:'function',path:`module${index}.js`,function:'double',args:[index+1],expected:2*(index+1)}));
  const hidden=checks.flatMap(check=>[{...check,args:[0],expected:0},{...check,args:[-5],expected:-10}]);
  const input={...automaticInput,delegation:'lead',description:'Build three independent deterministic arithmetic modules.',acceptanceCriteria:checks,hiddenAcceptanceCriteria:hidden};
  const spec=softwareSpec(input);
  const output={files:Object.fromEntries(checks.map(check=>[check.path,'function double(x){return x*2}']))};
  const results=await evaluateSoftware({spec,output});
  assert.equal(results.passed,true);
  assert.equal(results.counts.passed,9);
  assert.throws(()=>softwareSpec({...input,delegation:undefined}),/at most eight/);
});

test('buyers can explicitly commit automated-only acceptance for executable, diverse hidden checks',async()=>{
  const committed=softwareSpec(automaticInput);
  assert.equal(committed.acceptanceMode,'automated');
  const {acceptanceMode,...legacy}=automaticInput;
  assert.throws(()=>softwareSpec(legacy),/manual review/i);
  for(const modified of [
    {...automaticInput,hiddenAcceptanceCriteria:undefined},
    {...automaticInput,hiddenAcceptanceCriteria:[automaticInput.hiddenAcceptanceCriteria[0]]},
    {...automaticInput,hiddenAcceptanceCriteria:[automaticInput.acceptanceCriteria[0],automaticInput.hiddenAcceptanceCriteria[0]]},
    {...automaticInput,hiddenAcceptanceCriteria:automaticInput.hiddenAcceptanceCriteria.map(criterion=>({...criterion,expected:5}))},
    {...automaticInput,acceptanceCriteria:[{kind:'contains',path:'calc.js',value:'add'}]},
    {...automaticInput,hiddenAcceptanceCriteria:automaticInput.hiddenAcceptanceCriteria.map(criterion=>({...criterion,path:'other.js'}))},
    {...automaticInput,acceptanceCriteria:[...automaticInput.acceptanceCriteria,{kind:'manual',description:'A person must review the work.'}]},
    {...automaticInput,taskKind:'documentation'},
    {...automaticInput,acceptanceCriteria:automaticInput.acceptanceCriteria.map(criterion=>({...criterion,project:true}))},
  ])assert.throws(()=>softwareSpec(modified),/automated/i);
  assert.equal((await evaluateSoftware({spec:committed,output:{files:{'calc.js':'function add(){return 5}'}}})).passed,false);
  const output={files:{'calc.js':'function add(a,b){return a+b}'}};
  assert.equal((await evaluateSoftware({spec:committed,output})).passed,true);
  assert.throws(()=>validateSoftwareSubmission(committed,{files:{...output.files,'unused.js':'function other(){}'}}),/tested files/i);
  assert.deepEqual(validateSoftwareSubmission(committed,output),output.files);
});
