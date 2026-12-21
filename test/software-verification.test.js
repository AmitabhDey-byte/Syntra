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
      {kind:'function',path:'bad.js',function:'loop',args:[],expected:1}
    ]});
  const result=await evaluateSoftware({spec:restricted,output:{files:{'bad.py':'def read():\n return open("/app/.env").read()','bad.js':'function loop(){while(true){}}'}}});
  assert.equal(result.passed,false);
  assert.ok(result.criteria.every(item=>!item.passed));
  const bypass={...restricted,language:'javascript',acceptanceCriteria:[restricted.acceptanceCriteria[1]]};
  assert.equal((await evaluateSoftware({spec:bypass,output:{files:{'bad.js':'return 1;'}}})).passed,false);
  assert.throws(()=>softwareSpec({...restricted,sourceFiles:{'../secret':'x'}}));
  assert.ok(skillMatches({specialties:['Python','JavaScript']},{type:'software',title:'Fix calculator',category:'Software development',spec:restricted})>0);
  assert.equal(skillMatches({specialties:['Python']},{type:'software',title:'Fix calculator',category:'Software development',spec:restricted}),0);
  assert.ok(Array.from({length:12},(_,index)=>makeTask(index+1,{local:true})).every(job=>job.type!=='software'));
});
