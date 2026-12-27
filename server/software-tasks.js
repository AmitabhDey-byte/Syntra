import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten';
import { syntraEnv } from './env.js';
import { githubIssueBinding } from './github-issue-binding.js';

export const softwareType = 'software';
export const softwareKinds = ['development','bug-fix','code-review','testing','documentation','api-integration'];
export const softwareLanguages = ['python','javascript','mixed'];
export const softwareCategory = 'Software development';
const maxArtifactBytes=96*1024;
const root=fileURLToPath(new URL('../',import.meta.url));
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=(value,min,max)=>typeof value==='string'&&value.trim().length>=min&&value.length<=max;
const pathValid=path=>typeof path==='string'&&/^[A-Za-z0-9._/-]{1,140}$/.test(path)&&
  path.split('/').every(part=>part&&part!=='.'&&part!=='..');
const issueSource=/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|py)$/;
const functionName=name=>typeof name==='string'&&/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name);
const jsonSize=value=>Buffer.byteLength(JSON.stringify(value));
const sha256=value=>createHash('sha256').update(value).digest('hex');

function files(value,allowEmpty=false) {
  if(!object(value))throw new Error('Supply a map of relative file paths to source text.');
  const items=Object.entries(value);
  if((!allowEmpty&&!items.length)||items.length>24||items.some(([path,content])=>!pathValid(path)||typeof content!=='string'||content.length>maxArtifactBytes)||jsonSize(value)>maxArtifactBytes)
    throw new Error('Provide up to 24 valid relative text files within 96 KiB.');
  return Object.fromEntries(items);
}

function normalizeCriteria(items,kindLabel,startAt=1){
  if(!Array.isArray(items)||items.length<1||items.length>20)
    throw new Error(`Provide one to twenty ${kindLabel}.`);
  return items.map((criterion,index)=>{
    if(!object(criterion))throw new Error(`Invalid ${kindLabel.slice(0,-1)}.`);
    const {kind,path}=criterion;
    const base={id:`${kindLabel==='acceptance criteria'?'c':'h'}${startAt+index}`,kind};
    if(kind==='manual'&&text(criterion.description,10,500))return {...base,description:criterion.description.trim()};
    if(!pathValid(path))throw new Error(`An ${kindLabel.slice(0,-1)} must identify a valid relative file path.`);
    if(kind==='file')return {...base,path};
    if(['contains','not-contains'].includes(kind)&&text(criterion.value,1,1000))return {...base,path,value:criterion.value};
    if(kind==='sha256'&&typeof criterion.value==='string'&&/^[a-f0-9]{64}$/.test(criterion.value))return {...base,path,value:criterion.value};
    if(kind==='json-equals'&&Object.hasOwn(criterion,'expected')&&jsonSize(criterion.expected)<=4096)return {...base,path,expected:criterion.expected};
    if(kind==='function'&&functionName(criterion.function)&&Array.isArray(criterion.args)&&criterion.args.length<=12&&
        Object.hasOwn(criterion,'expected')&&jsonSize(criterion.args)<=4096&&jsonSize(criterion.expected)<=4096){
      const language=path.endsWith('.py')?'python':/\.(m?js)$/.test(path)?'javascript':null;
      if(!language||language==='python'&&criterion.function.includes('$'))throw new Error('Function checks must reference a valid source file in the selected language.');
      return {...base,path,language,function:criterion.function,args:criterion.args,expected:criterion.expected};
    }
    throw new Error(`Unsupported or invalid ${kindLabel.slice(0,-1)}.`);
  });
}

export function softwareSpec(input) {
  if(!object(input)||!softwareKinds.includes(input.taskKind)||!softwareLanguages.includes(input.language)||!text(input.description,20,2000))
    throw new Error('Provide a software task kind, language and a clear description of 20-2000 characters.');
  const requiredSkills=input.requiredSkills ?? [];
  if(!Array.isArray(requiredSkills)||requiredSkills.length>5||requiredSkills.some(skill=>!text(skill,2,32)))
    throw new Error('Provide up to five required skills.');
  const acceptanceCriteria=normalizeCriteria(input.acceptanceCriteria,'acceptance criteria');
  const hiddenAcceptanceCriteria=input.hiddenAcceptanceCriteria===undefined?[]:normalizeCriteria(input.hiddenAcceptanceCriteria,'hidden acceptance criteria',acceptanceCriteria.length+1);
  const all=[...acceptanceCriteria,...hiddenAcceptanceCriteria];
  if(all.length>20)throw new Error('Provide no more than twenty acceptance criteria in total.');
  for(const criterion of all.filter(item=>item.kind==='function')){
    if(input.language!=='mixed'&&criterion.language!==input.language)throw new Error('Function checks must reference a source file in the selected language.');
  }
  if(all.filter(item=>item.kind==='function').length>8) throw new Error('Provide at most eight executable checks.');
  if(!all.some(item=>item.kind!=='manual')) throw new Error('Provide at least one automated criterion.');
  if(!acceptanceCriteria.some(item=>item.kind==='manual'))
    throw new Error('Software jobs require at least one visible manual review criterion before escrow can be released.');
  const sourceFiles=files(input.sourceFiles ?? {},true);
  const spec={version:1,taskKind:input.taskKind,language:input.language,description:input.description.trim(),
    requiredSkills:[...new Set(requiredSkills.map(skill=>skill.trim()))],sourceFiles,acceptanceCriteria};
  if(hiddenAcceptanceCriteria.some(item=>item.kind==='manual'))throw new Error('Hidden acceptance criteria must be automated checks; manual review belongs in visible criteria.');
  if(hiddenAcceptanceCriteria.length)spec.hiddenAcceptanceCriteria=hiddenAcceptanceCriteria;
  if(githubIssueBinding(spec.description)){
    const paths=Object.keys(sourceFiles);
    if(spec.taskKind!=='bug-fix'||!paths.length||paths.length>4||!paths.every(path=>issueSource.test(path))||
      !acceptanceCriteria.some(item=>item.kind==='function')||!hiddenAcceptanceCriteria.length||
      all.some(item=>item.kind!=='manual'&&(item.kind!=='function'||!paths.includes(item.path))))
      throw new Error('GitHub issue jobs require pinned standalone source files, public function regressions and hidden function checks.');
  }
  if(jsonSize(spec)>maxArtifactBytes)throw new Error('The software specification exceeds 96 KiB.');
  return spec;
}

export function validateSoftwareOutput(output) {
  if(!object(output)||!Object.hasOwn(output,'files')||Object.keys(output).some(key=>!['files','summary'].includes(key)))
    throw new Error('Provide a deliverable containing a files map and optional summary.');
  if(output.summary!==undefined&&!text(output.summary,1,2000))throw new Error('Invalid deliverable summary.');
  return files(output.files);
}

export function validateSoftwareSubmission(spec,output) {
  const delivered=validateSoftwareOutput(output);
  if(githubIssueBinding(spec?.description)){
    const original=spec.sourceFiles||{};
    const paths=Object.keys(original).sort();
    if(!paths.length||JSON.stringify(Object.keys(delivered).sort())!==JSON.stringify(paths)||!paths.some(path=>delivered[path]!==original[path]))
      throw new Error('GitHub issue deliveries must change only the exact pinned source files.');
  }
  return delivered;
}

// A separate Wasmtime process executes Python inside a guest with no host
// directories, environment, or network. Never execute submitted host code.
function pythonCases(cases) {
  if(!cases.length)return Promise.resolve([]);
  return new Promise((resolve,reject)=>{
    const python=syntraEnv('PYTHON') || (process.platform==='win32'?'python':'python3');
    const env={PATH:process.env.PATH,PYTHONUTF8:'1'};
    if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
    const child=spawn(python,['-m','backend.software_runner'],{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='', done=false;
    const finish=(error,result)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(result);};
    const timer=setTimeout(()=>{child.kill();finish(new Error('Python verifier timed out.'));},20000);
    child.stdout.on('data',chunk=>{
      output+=chunk.toString();
      if(Buffer.byteLength(output)>64*1024){child.kill();finish(new Error('Python verifier output limit.'));}
    });
    child.stderr.resume();
    child.on('error',error=>finish(error));
    child.stdin.on('error',()=>{});
    child.on('close',code=>{
      if(code!==0)return finish(new Error('Python verifier unavailable.'));
      try{const result=JSON.parse(output);if(!Array.isArray(result)||result.length!==cases.length)throw new Error();finish(null,result);}
      catch{finish(new Error('Python verifier returned an invalid response.'));}
    });
    child.stdin.end(JSON.stringify(cases));
  });
}

async function javascriptCase(source,criterion) {
  const vm=(await getQuickJS()).newContext();
  vm.runtime.setMemoryLimit(8*1024*1024);
  vm.runtime.setMaxStackSize(256*1024);
  vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now()+250));
  // The guest receives only source and arguments; expected values are compared
  // on the host. Load the source independently before calling the exported
  // function, so a top-level return cannot bypass the invocation.
  try {
    vm.unwrapResult(vm.evalCode(source,criterion.path,{type:'global'})).dispose();
    const result=vm.unwrapResult(vm.evalCode(`${criterion.function}(...${JSON.stringify(criterion.args)})`,'acceptance.js',{type:'global'}));
    try{return isDeepStrictEqual(vm.dump(result),criterion.expected);}
    finally{result.dispose();}
  } catch { return false; }
  finally{vm.dispose();}
}

export async function evaluateSoftware(job,{requireReview=true}={}) {
  const delivered=validateSoftwareOutput(job.output);
  const spec=job.spec, results=[];
  const python=[];
  const criteria=[...(spec.acceptanceCriteria||[]),...(spec.hiddenAcceptanceCriteria||[])];
  for(const criterion of criteria){
    let passed=false;
    const content=Object.hasOwn(delivered,criterion.path)?delivered[criterion.path]:undefined;
    switch(criterion.kind){
      case 'manual':
        passed=Boolean(job.review?.proof===job.proof && job.review?.acceptedCriteria?.includes(criterion.id));
        break;
      case 'file':passed=typeof content==='string'&&content.trim().length>0;break;
      case 'contains':passed=typeof content==='string'&&content.includes(criterion.value);break;
      case 'not-contains':passed=typeof content==='string'&&!content.includes(criterion.value);break;
      case 'sha256':passed=typeof content==='string'&&sha256(content)===criterion.value;break;
      case 'json-equals':
        try{passed=typeof content==='string'&&isDeepStrictEqual(JSON.parse(content),criterion.expected);}catch{}
        break;
      case 'function':
        if(typeof content==='string'){
          if(criterion.language==='python'){python.push({index:results.length,code:content,function:criterion.function,args:criterion.args,expected:criterion.expected});}
          else passed=await javascriptCase(content,criterion);
        }
        break;
    }
    results.push({id:criterion.id,kind:criterion.kind,passed,hidden:!spec.acceptanceCriteria?.some(item=>item.id===criterion.id)});
  }
  if(python.length){
    const cases=python.map(({code,function:fn,args})=>({code,function:fn,args}));
    const evaluated=await pythonCases(cases);
    for(const [index,item] of python.entries())results[item.index].passed=evaluated[index]?.ok===true&&isDeepStrictEqual(evaluated[index].result,item.expected);
  }
  const visible=results.filter(result=>!result.hidden);
  return {passed:results.every(result=>result.passed||!requireReview&&result.kind==='manual'),criteria:visible,hiddenCriteriaCount:results.length-visible.length};
}
