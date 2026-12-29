import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { syntraEnv } from './env.js';
import { githubIssueBinding,githubPullRequestBinding } from './github-issue-binding.js';

export const softwareType = 'software';
export const softwareKinds = ['development','bug-fix','code-review','testing','documentation','api-integration'];
export const softwareLanguages = ['python','javascript','typescript','mixed'];
export const softwareCategory = 'Software development';
export const automatedSoftwareDefaultMaxBudget = 1_000_000;
export const leadSoftwareMaxFiles = 8;
const maxVerifierBatch = 8;
const maxLeadChecks = leadSoftwareMaxFiles * 3;
const guestTimeoutMs = 20_000;
const maxArtifactBytes=96*1024;
const root=fileURLToPath(new URL('../',import.meta.url));
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=(value,min,max)=>typeof value==='string'&&value.trim().length>=min&&value.length<=max;
const pathValid=path=>typeof path==='string'&&/^[A-Za-z0-9._/-]{1,140}$/.test(path)&&
  path.split('/').every(part=>part&&part!=='.'&&part!=='..');
const issueSource=/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|py|ts)$/;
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
      const language=path.endsWith('.py')?'python':/\.m?ts$/.test(path)?'typescript':/\.m?js$/.test(path)?'javascript':null;
      if(!language||language==='python'&&criterion.function.includes('$'))throw new Error('Function checks must reference a valid source file in the selected language.');
      if(criterion.project!==undefined && typeof criterion.project!=='boolean')throw new Error('Project checks require a boolean project option.');
      return {...base,path,language,function:criterion.function,args:criterion.args,expected:criterion.expected,...(criterion.project===true?{project:true}:{})};
    }
    throw new Error(`Unsupported or invalid ${kindLabel.slice(0,-1)}.`);
  });
}

function validateAutomatedCriteria(input,visible,hidden,sourceFiles) {
  if(!['development','bug-fix','testing'].includes(input.taskKind)||githubIssueBinding(input.description)||
    [...visible,...hidden].some(criterion=>criterion.kind!=='function'||criterion.project))
    throw new Error('Automated acceptance is limited to standalone development, bug-fix or testing tasks with executable function checks.');
  const groups=new Map();
  for(const criterion of [...visible,...hidden]){
    const key=`${criterion.path}:${criterion.function}`;
    if(!groups.has(key))groups.set(key,{visible:[],hidden:[]});
    groups.get(key)[visible.includes(criterion)?'visible':'hidden'].push(criterion);
  }
  for(const group of groups.values()){
    const cases=[...group.visible,...group.hidden];
    if(!group.visible.length||group.hidden.length<2||cases.some((criterion,index)=>cases.slice(0,index).some(previous=>isDeepStrictEqual(previous.args,criterion.args)))||
      cases.every(criterion=>isDeepStrictEqual(criterion.expected,cases[0].expected)))
      throw new Error('Automated acceptance requires a public check, two distinct hidden inputs for every tested function, and varied expected results.');
  }
  const testedPaths=new Set(visible.map(criterion=>criterion.path));
  if(Object.keys(sourceFiles).some(path=>!testedPaths.has(path)))
    throw new Error('Automated acceptance permits source files only at publicly tested paths.');
  if(input.taskKind==='bug-fix'&&Object.keys(sourceFiles).length!==testedPaths.size)
    throw new Error('Automated acceptance of a bug fix requires all original source files at the tested paths.');
}

export function validateAutomatedSoftwareAdmission(spec,budget,supportsTrustV2,maxBudget=automatedSoftwareDefaultMaxBudget) {
  if(spec.delegation==='lead'&&!supportsTrustV2)throw new Error('Lead-managed software projects require Trust V2 escrow.');
  if(spec.acceptanceMode!=='automated')return;
  if(!supportsTrustV2)throw new Error('Automated software acceptance requires Trust V2 escrow.');
  if(budget>maxBudget)throw new Error(`Automated software acceptance has a maximum budget of ${maxBudget} atomic units.`);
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
  const isLead=input.delegation==='lead';
  if(all.length>(isLead?maxLeadChecks:20))throw new Error(isLead?'Provide at most 24 checks for a lead job.':'Provide no more than twenty acceptance criteria in total.');
  const executable=all.filter(item=>item.kind==='function');
  for(const criterion of executable){
    if(input.language!=='mixed'&&criterion.language!==input.language&&!(input.language==='typescript'&&criterion.language==='javascript'))throw new Error('Function checks must reference a source file in the selected language.');
  }
  if(!isLead&&executable.length>maxVerifierBatch) throw new Error('Provide at most eight executable checks.');
  if(!all.some(item=>item.kind!=='manual')) throw new Error('Provide at least one automated criterion.');
  const acceptanceMode=input.acceptanceMode??'manual';
  if(!['manual','automated'].includes(acceptanceMode))throw new Error('Choose manual or automated acceptance.');
  if(acceptanceMode==='manual'&&!acceptanceCriteria.some(item=>item.kind==='manual'))
    throw new Error('Software jobs require at least one visible manual review criterion before escrow can be released.');
  const sourceFiles=files(input.sourceFiles ?? {},true);
  const testedFiles=new Set(acceptanceCriteria.filter(criterion=>criterion.kind==='function').map(criterion=>criterion.path));
  if(input.delegation!==undefined&&(input.delegation!=='lead'||Object.keys(sourceFiles).length||!['development','testing'].includes(input.taskKind)||
      acceptanceMode!=='automated'||testedFiles.size<2||testedFiles.size>leadSoftwareMaxFiles))
    throw new Error('Lead delegation requires automated standalone development or testing with two to eight independently tested files and no attached source files.');
  if(isLead&&[...testedFiles].some(path=>executable.filter(criterion=>criterion.path===path).length>maxVerifierBatch))
    throw new Error('A lead job permits at most eight executable checks per file.');
  if(acceptanceMode==='automated')validateAutomatedCriteria(input,acceptanceCriteria,hiddenAcceptanceCriteria,sourceFiles);
  const spec={version:1,taskKind:input.taskKind,language:input.language,description:input.description.trim(),
    requiredSkills:[...new Set(requiredSkills.map(skill=>skill.trim()))],sourceFiles,acceptanceCriteria};
  if(acceptanceMode==='automated')spec.acceptanceMode=acceptanceMode;
  if(input.delegation==='lead')spec.delegation='lead';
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
  if(!object(output)||!Object.hasOwn(output,'files')||Object.keys(output).some(key=>!['files','summary','pullRequest'].includes(key)))
    throw new Error('Provide a deliverable containing a files map and optional summary.');
  if(output.summary!==undefined&&!text(output.summary,1,2000))throw new Error('Invalid deliverable summary.');
  if(output.pullRequest!==undefined&&!githubPullRequestBinding(output.pullRequest))throw new Error('Invalid pinned public GitHub pull request.');
  return files(output.files);
}

export function validateSoftwareSubmission(spec,output) {
  const delivered=validateSoftwareOutput(output);
  if(spec?.acceptanceMode==='automated'){
    const testedPaths=[...new Set(spec.acceptanceCriteria.map(criterion=>criterion.path))].sort();
    if(output.pullRequest||!isDeepStrictEqual(Object.keys(delivered).sort(),testedPaths))throw new Error('Automated acceptance requires delivery of exactly the publicly tested files.');
    if(spec.taskKind==='bug-fix'&&!Object.entries(spec.sourceFiles).some(([path,source])=>delivered[path]!==source))
      throw new Error('Automated bug-fix acceptance requires a change to the original tested source.');
  }
  const issue=githubIssueBinding(spec?.description);
  if(output.pullRequest&&(!issue||githubPullRequestBinding(output.pullRequest).repository.toLowerCase()!==issue.repository.toLowerCase()))throw new Error('The pull request needs to belong to the committed GitHub issue repository.');
  if(issue){
    const original=spec.sourceFiles||{};
    const paths=Object.keys(original).sort();
    if(!paths.length||JSON.stringify(Object.keys(delivered).sort())!==JSON.stringify(paths)||!paths.some(path=>delivered[path]!==original[path]))
      throw new Error('GitHub issue deliveries must change only the exact pinned source files.');
  }
  return delivered;
}

// Each guest batch runs in a separate process. Neither untrusted code nor its
// stdout is executed or evaluated in the market process.
function guestCases(cases, language, timeout = guestTimeoutMs) {
  if(!cases.length)return Promise.resolve([]);
  return new Promise((resolve,reject)=>{
    const python=syntraEnv('PYTHON') || (process.platform==='win32'?'python':'python3');
    const env={PATH:process.env.PATH,PYTHONUTF8:'1'};
    if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
    const javascript=language==='javascript';
    const child=spawn(javascript?process.execPath:python,javascript?['--max-old-space-size=128',fileURLToPath(new URL('./javascript-runner.js',import.meta.url))]:['-m','backend.software_runner'],{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='', done=false;
    const finish=(error,result)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(result);};
    const timer=setTimeout(()=>{child.kill();finish(new Error('Isolated verifier timed out.'));},timeout);
    child.stdout.on('data',chunk=>{
      output+=chunk.toString();
      if(Buffer.byteLength(output)>256*1024){child.kill();finish(new Error('Isolated verifier output limit.'));}
    });
    child.stderr.resume();
    child.on('error',error=>finish(error));
    child.stdin.on('error',()=>{});
    child.on('close',code=>{
      if(code!==0)return finish(new Error('Isolated verifier unavailable.'));
      try{const result=JSON.parse(output);if(!Array.isArray(result)||result.length!==cases.length)throw new Error();finish(null,result);}
      catch{finish(new Error('Isolated verifier returned an invalid response.'));}
    });
    child.stdin.end(JSON.stringify(cases));
  });
}

export async function evaluateSoftware(job,{requireReview=true}={}) {
  const delivered=validateSoftwareOutput(job.output);
  const spec=job.spec, results=[];
  const python=[],javascript=[];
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
          const batch=criterion.language==='python'?python:javascript;
          batch.push({index:results.length,code:content,path:criterion.path,function:criterion.function,args:criterion.args,expected:criterion.expected,...(criterion.project?{project:true,files:delivered}:{})});
        }
        break;
    }
    results.push({id:criterion.id,kind:criterion.kind,passed,hidden:!spec.acceptanceCriteria?.some(item=>item.id===criterion.id)});
  }
  const verificationDeadline=Date.now()+2*guestTimeoutMs;
  for(const [language,executions] of [['python',python],['javascript',javascript]]){
    for(let offset=0;offset<executions.length;offset+=maxVerifierBatch){
      const remaining=verificationDeadline-Date.now();
      if(remaining<=0)throw new Error('Isolated verifier timed out.');
      const batch=executions.slice(offset,offset+maxVerifierBatch);
      const cases=batch.map(({index,expected,...invocation})=>invocation);
      const evaluated=await guestCases(cases,language,Math.min(remaining,guestTimeoutMs));
      for(const [index,item] of batch.entries()){
        const response=evaluated[index];
        results[item.index].passed=response?.ok===true&&isDeepStrictEqual(response.result,item.expected);
        if(response?.ok!==true)results[item.index].executionRejected=true;
      }
    }
  }
  const visible=results.filter(result=>!result.hidden);
  const automated=results.filter(item=>item.kind!=='manual');
  return {passed:results.every(result=>result.passed||!requireReview&&result.kind==='manual'),criteria:visible,hiddenCriteriaCount:results.length-visible.length,
    counts:{automated:automated.length,passed:automated.filter(item=>item.passed).length,failed:automated.filter(item=>!item.passed).length,
      executionRejected:automated.filter(item=>item.executionRejected).length,manual:results.length-automated.length,manualPassed:results.filter(item=>item.kind==='manual'&&item.passed).length}};
}
