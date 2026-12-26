import { test } from 'node:test';
import assert from 'node:assert/strict';
import { softwareSpec, evaluateSoftware } from '../server/software-tasks.js';
import { makeTask } from '../server/work.js';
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
