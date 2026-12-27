import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('a guest can save a software bug-fix draft without publishing or funding it', async () => {
  const source=await readFile(new URL('../public/mission.js',import.meta.url),'utf8');
  const listeners={};
  const calls=[];
  const stored=new Map();
  const prompt={value:'Fix a Python bug in interval merging. Add a regression test. Budget 0.50 test USDC.'};
  const form={addEventListener(_,callback){listeners.edit=callback;}};
  const result={innerHTML:'',querySelector(){return {focus(){}};},addEventListener(_,callback){listeners.save=callback;}};

  runInNewContext(source,{
    document:{getElementById:id=>({'public-mission-prompt':form,'public-mission-result':result,'public-prompt':prompt})[id],addEventListener(){}},
    crypto:{randomUUID:()=> 'fixture-draft'},
    fetch:async path=>{calls.push(path);return {ok:true,json:async()=>({user:null})};},
    localStorage:{getItem:key=>stored.get(key),setItem:(key,value)=>stored.set(key,value)},
    FormData:class {constructor(target){this.fields=target.fields;} get(name){return this.fields[name];}},
  });

  listeners.edit({preventDefault(){}});
  assert.match(result.innerHTML,/<option selected>Software development<\/option>/);
  assert.match(result.innerHTML,/name="budget"[^>]+value="0\.5"/);
  assert.match(result.innerHTML,/value="Fix a Python bug in interval merging"/);
  await listeners.save({preventDefault(){},target:{id:'public-draft-editor',dataset:{id:'fixture-draft'},fields:{
    title:'Fix a Python bug in interval merging',description:prompt.value,category:'Software development',budget:'0.5',deadline:'6',
  }}});

  const [draft]=JSON.parse(stored.get('relay:mission-drafts:guest'));
  assert.equal(draft.category,'Software development');
  assert.equal(draft.budget,0.5);
  assert.match(result.innerHTML,/\/sign-in\?next=%2Fmission-control%3Fdraft%3Dfixture-draft/);
  assert.deepEqual(calls,['/api/account']);
});
