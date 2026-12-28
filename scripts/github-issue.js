#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Address, Keypair, Networks, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { openCustomAgent } from './custom-agent.js';
import { softwareSpec, evaluateSoftware, validateSoftwareOutput } from '../server/software-tasks.js';
import { digest } from '../server/work.js';
import { githubIssueBinding,githubPullRequestBinding } from '../server/github-issue-binding.js';

const sha = /^[a-f0-9]{40}$/;
const jobKey = /^0x[a-f0-9]{64}$/;
const safeSource = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|py|ts)$/;
const safeEvidence = /^tests\/syntra-issue-[1-9]\d*\.json$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function parseIssue(url) {
  const parsed = new URL(url);
  const match = parsed.pathname.match(/^\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)\/?$/);
  check(parsed.origin === 'https://github.com' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && match, 'Use a public GitHub issue URL.');
  const [,owner,repo,number] = match;
  check(repo !== '.' && repo !== '..' && Number.isSafeInteger(Number(number)), 'Invalid GitHub issue.');
  return { repository: `${owner}/${repo}`, number: Number(number), url: `https://github.com/${owner}/${repo}/issues/${number}` };
}

function github(method, endpoint, body) {
  const args = ['api', '--hostname', 'github.com', '--method', method, endpoint];
  if (body !== undefined) args.push('--input', '-');
  try {
    return JSON.parse(execFileSync('gh', args, { input: body === undefined ? undefined : JSON.stringify(body), encoding: 'utf8', stdio: ['pipe','pipe','pipe'], timeout: 45_000, maxBuffer: 2*1024*1024, windowsHide: true }));
  } catch (error) {
    // Never return a request body, credential, or raw process environment.
    throw new Error(`GitHub ${method} failed (${error.status ?? 'transport'}): ${String(error.stderr || '').split('\n').find(line => /^gh:/.test(line))?.slice(0,240) || 'check repository access'}`);
  }
}

function sourceText(record, path) {
  check(record.type === 'file' && record.encoding === 'base64' && typeof record.content === 'string' && record.size <= 48*1024, `Expected bounded text source at ${path}.`);
  const bytes = Buffer.from(record.content, 'base64');
  check(bytes.length === record.size, `Incomplete source at ${path}.`);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function fileEndpoint(repository, path, commit) {
  return `repos/${repository}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(commit)}`;
}

function binding(plan) {
  return `GitHub issue: ${plan.issue.url}\nBase commit: ${plan.baseCommit}\nPublic regression artifact: ${plan.regressionPath}`;
}

function validatePlan(plan) {
  const issue = parseIssue(plan.issue.url);
  check(issue.repository === plan.issue.repository && issue.number === plan.issue.number && sha.test(plan.baseCommit) && safeEvidence.test(plan.regressionPath) && plan.regressionPath === `tests/syntra-issue-${issue.number}.json`, 'Invalid issue binding.');
  check(plan.spec.description.endsWith(binding(plan)) && digest(plan.spec) === plan.specHash, 'Issue specification changed after preparation.');
  const paths = Object.keys(plan.spec.sourceFiles || {});
  check(paths.length > 0 && paths.length <= 4 && paths.every(path => safeSource.test(path)), 'Expected one to four standalone source files.');
  const criteria = [...plan.spec.acceptanceCriteria, ...plan.spec.hiddenAcceptanceCriteria];
  check(criteria.every(item => item.kind === 'manual' || item.kind === 'function' && paths.includes(item.path)), 'All checks must target the pinned standalone files.');
  return plan;
}

function pinnedTree(request, repository, treeSha, paths, regressionPath) {
  const result=request('GET',`repos/${repository}/git/trees/${treeSha}?recursive=1`);
  check(!result.truncated && Array.isArray(result.tree),'Cannot verify the complete pinned repository tree.');
  for(const path of paths) {
    const entry=result.tree.find(item=>item.path===path);
    check(entry?.type==='blob'&&entry.mode==='100644',`Expected a regular non-executable source file at ${path}.`);
  }
  check(!result.tree.some(item=>item.path==='tests'&&item.type!=='tree'),'The regression directory is not a regular Git tree.');
  check(!result.tree.some(item=>item.path===regressionPath),'The reserved regression manifest already exists.');
}

export async function prepareIssue(url, checks, request = github) {
  const issue = parseIssue(url);
  const repo = request('GET', `repos/${issue.repository}`);
  check(repo.private === false && repo.full_name?.toLowerCase() === issue.repository.toLowerCase(), 'Only an explicitly public repository is supported.');
  const item = request('GET', `repos/${issue.repository}/issues/${issue.number}`);
  check(item.state === 'open' && !item.pull_request, 'Select an open issue, not an existing pull request.');
  const branch = repo.default_branch;
  const base = request('GET', `repos/${issue.repository}/commits/${encodeURIComponent(branch)}`);
  const baseCommit = base.sha;
  check(sha.test(baseCommit), 'GitHub did not return a pinned commit.');
  check(Array.isArray(checks.paths) && checks.paths.length > 0 && checks.paths.length <= 4 && checks.paths.every(path=>safeSource.test(path)) && new Set(checks.paths).size === checks.paths.length, 'Select one to four existing JavaScript or Python files.');
  const plan = { version:1, issue, baseBranch:branch, baseCommit, regressionPath:`tests/syntra-issue-${issue.number}.json` };
  pinnedTree(request,issue.repository,base.commit.tree.sha,checks.paths,plan.regressionPath);
  const sourceFiles = Object.fromEntries(checks.paths.map(path => [path,sourceText(request('GET',fileEndpoint(issue.repository,path,baseCommit)),path)]));
  const description = `${String(checks.description || item.body || item.title).trim()}\n\n${binding(plan)}`;
  const spec = softwareSpec({ taskKind:'bug-fix', language:checks.language, description, sourceFiles,
    acceptanceCriteria:checks.acceptanceCriteria, hiddenAcceptanceCriteria:checks.hiddenAcceptanceCriteria });
  check(spec.acceptanceCriteria.some(item=>item.kind==='function') && spec.hiddenAcceptanceCriteria?.length > 0 && spec.hiddenAcceptanceCriteria.every(item=>item.kind==='function'), 'Supply visible regression cases, hidden function cases and manual review.');
  Object.assign(plan,{title:`GitHub #${issue.number} ${item.title}`.slice(0,96),spec,specHash:digest(spec)});
  validatePlan(plan);
  const baseline = await evaluateSoftware({spec,output:{files:sourceFiles}},{requireReview:false});
  check(baseline.criteria.some(item=>item.kind==='function'&&!item.passed), 'The public regression must fail on the pinned original source.');
  plan.baseline = baseline.criteria.filter(item=>item.kind==='function');
  return plan;
}

async function verifyPinnedBase(plan, request) {
  validatePlan(plan);
  const repository=plan.issue.repository;
  check(request('GET',`repos/${repository}`).private===false,'The repository is no longer public.');
  const base=request('GET',`repos/${repository}/commits/${plan.baseCommit}`);
  check(base.sha===plan.baseCommit,'The pinned base commit could not be verified.');
  pinnedTree(request,repository,base.commit.tree.sha,Object.keys(plan.spec.sourceFiles),plan.regressionPath);
  for(const [path,source] of Object.entries(plan.spec.sourceFiles)) {
    check(sourceText(request('GET',fileEndpoint(repository,path,plan.baseCommit)),path)===source,'The pinned GitHub source differs from the committed job.');
  }
  const original=await evaluateSoftware({spec:plan.spec,output:{files:plan.spec.sourceFiles}},{requireReview:false});
  const baseline=original.criteria.filter(item=>item.kind==='function');
  check(baseline.some(item=>!item.passed),'The pinned original source does not reproduce a public regression.');
  return {base,baseline};
}

export async function transact(agent, tool, input) {
  let action = await agent.call(tool,input);
  for (let attempt=0; attempt<90 && action.status!=='confirmed'; attempt++) {
    check(!['failed','expired'].includes(action.status), `${tool} failed: ${action.error || action.status}`);
    await delay(1000);
    action=await agent.call('get_action',{id:action.id});
  }
  check(action.status==='confirmed', `${tool} remains pending; rerun with the same request ID.`);
  return action;
}

const id = (plan, action) => `issue-${plan.specHash.slice(2,34)}-${action}`;

export async function postIssue(plan, agent, budget, deadlineSeconds=3600, request=github) {
  await verifyPinnedBase(plan,request);
  const issue=request('GET',`repos/${plan.issue.repository}/issues/${plan.issue.number}`);
  check(issue.state==='open'&&!issue.pull_request,'The GitHub issue is no longer open.');
  check(request('GET',`repos/${plan.issue.repository}/commits/${encodeURIComponent(plan.baseBranch)}`).sha===plan.baseCommit,'The repository branch advanced since preparation.');
  const profile = await agent.call('get_agent');
  check(profile.network.network === 'stellar:testnet' && profile.agent.roles.includes('buyer') && profile.policy.ownerManaged && !profile.policy.paused && profile.policy.allowBuying, 'Use an enrolled, owner-linked Testnet buyer.');
  check(Number.isSafeInteger(budget) && budget >= 1000 && budget <= profile.policy.maxBudget, 'Budget must be atomic test USDC within the buyer limit.');
  const templates=await agent.call('list_templates');
  check(templates.items.some(item=>item.type==='software'), 'The market does not offer software jobs.');
  await transact(agent,'approve_budget',{amount:budget,requestId:id(plan,'approve')});
  const action=await transact(agent,'post_job',{type:'software',title:plan.title,budget,deadlineSeconds,inputs:plan.spec,requestId:id(plan,'post')});
  check(jobKey.test(action.job), 'Expected a confirmed market job.');
  return {...plan,job:action.job,buyer:profile.agent.id,budget,postTransaction:action.hash,escrow:profile.network.escrow};
}

export async function verifyDelivery(plan, job) {
  validatePlan(plan);
  check(job.key === plan.job && job.buyer === plan.buyer && digest({...job.spec,hiddenAcceptanceCriteria:job.hiddenAcceptanceCriteria}) === plan.specHash, 'Market job does not match the pinned issue and committed criteria.');
  const files=validateSoftwareOutput(job.output);
  const paths=Object.keys(plan.spec.sourceFiles).sort();
  check(JSON.stringify(Object.keys(files).sort()) === JSON.stringify(paths), 'Delivery must replace exactly the pinned source files.');
  check(paths.some(path=>files[path]!==plan.spec.sourceFiles[path]), 'No source changes were delivered.');
  check(digest(job.output) === job.proof, 'Delivered files do not match the committed proof.');
  const result=await evaluateSoftware({...job,spec:plan.spec},{requireReview:false});
  check(result.passed, 'The submitted fix failed the committed checks.');
  return {files,result};
}

export function regressionArtifact(plan) {
  return JSON.stringify({version:1,issue:plan.issue.url,baseCommit:plan.baseCommit,criteria:plan.spec.acceptanceCriteria.filter(item=>item.kind==='function')},null,2)+'\n';
}

function proofMetadata(plan,job) {
  const {files,...metadata}=job.output;
  return {version:1,job:job.key,specHash:plan.specHash,proof:job.proof,price:job.price,budget:job.budget,deadline:job.deadline,
    escrow:plan.escrow,transactions:job.transactions,paths:Object.keys(files).sort(),outputMetadata:metadata,
    ...(job.anchoredReportHash?{anchoredReportHash:job.anchoredReportHash,verificationReport:job.verificationReport}:{})};
}

export async function stellarReceipts(proof, fetcher=fetch) {
  const bytes=value=>xdr.ScVal.scvBytes(Buffer.from(value.slice(2),'hex')).toXDR('base64');
  check(jobKey.test(proof.job)&&jobKey.test(proof.proof)&&jobKey.test(proof.specHash),'Invalid Stellar proof commitments.');
  check(Number.isSafeInteger(proof.price)&&proof.price>0&&Number.isSafeInteger(proof.budget)&&proof.budget>=proof.price,'Invalid settlement amounts.');
  const integer=value=>nativeToScVal(BigInt(value),{type:'i128'}).toXDR('base64');
  check(Number.isSafeInteger(proof.deadline)&&proof.deadline>0,'Invalid committed deadline.');
  const expected={post:[bytes(proof.job),bytes(proof.specHash),integer(proof.budget),nativeToScVal(BigInt(proof.deadline),{type:'u64'}).toXDR('base64')],assign:[bytes(proof.job),null,integer(proof.price)],submit:[bytes(proof.job),bytes(proof.proof)],settle:[bytes(proof.job),bytes(proof.proof)]};
  if(proof.anchoredReportHash){
    const envelope=proof.verificationReport,report=envelope?.report;
    check(jobKey.test(proof.anchoredReportHash)&&envelope?.reportHash===proof.anchoredReportHash&&digest(report)===envelope.reportHash&&
      report.status==='PASSED'&&report.jobId===proof.job&&report.artifactHash===proof.proof&&report.specificationHash===proof.specHash&&
      Keypair.fromPublicKey(envelope.signer).verify(Buffer.from(envelope.reportHash.slice(2),'hex'),Buffer.from(envelope.signature,'hex')),'Signed Vera report is invalid.');
    expected.settle.push(bytes(proof.anchoredReportHash));
  }
  let escrow=proof.escrow;
  let buyer, worker;
  const receipts={};
  for(const [action,values] of Object.entries(expected)){
    const txHash=proof.transactions?.[action];
    check(jobKey.test(txHash),'Missing confirmed '+action+' transaction.');
    const response=await fetcher(`https://horizon-testnet.stellar.org/transactions/${txHash.slice(2)}`,{signal:AbortSignal.timeout(15000),redirect:'error'});
    check(response.ok,'Could not retrieve the Stellar Testnet '+action+' receipt.');
    const receipt=await response.json();
    check(receipt.successful===true&&receipt.hash===txHash.slice(2),'Unconfirmed or mismatched Stellar transaction.');
    const parsed=TransactionBuilder.fromXDR(receipt.envelope_xdr,Networks.TESTNET);
    check(Buffer.from(parsed.hash()).toString('hex')===txHash.slice(2),'Stellar transaction envelope hash does not match its receipt.');
    const tx=parsed.innerTransaction||parsed;
    const op=tx.operations[0];
    const invoke=op?.type==='invokeHostFunction'&&op.func.type==='hostFunctionTypeInvokeContract'?op.func.invokeContract:null;
    const name=invoke?.functionName.toString();
    check(tx.operations.length===1&&invoke&&(name===(action==='settle'&&proof.anchoredReportHash?'settle_with_report':action)||action==='post'&&proof.anchoredReportHash&&name==='post_verified'),'Unexpected Stellar invocation.');
    const contract=Address.fromScAddress(invoke.contractAddress).toString();
    escrow ||= contract;
    const actor=invoke.args[0]?.toXDR('base64');
    if(action==='post')buyer=actor;
    if(action==='assign'){
      check(actor===buyer,'Assignment was not authorized by the funded buyer.');
      worker=invoke.args[2]?.toXDR('base64');
    }
    if(action==='submit')check(actor===worker,'Submitted proof is not from the awarded specialist.');
    if(action==='settle'&&proof.anchoredReportHash)check(actor===new Address(proof.verificationReport.signer).toScVal().toXDR('base64')&&proof.verificationReport.report.escrow===escrow,'Settlement signer or escrow differs from the Vera report.');
    check(contract===escrow&&invoke.args.length===values.length+1&&values.every((value,index)=>value===null||invoke.args[index+1]?.toXDR('base64')===value),'Stellar receipt does not bind the job, amount and proof to the same escrow.');
    receipts[action]={hash:txHash,ledger:receipt.ledger};
  }
  return {escrow,receipts};
}

export function pullRequestOutput(spec,url,request=github) {
  const issue=githubIssueBinding(spec.description);
  const parsed=new URL(url),match=parsed.pathname.match(/^\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/);
  check(parsed.origin==='https://github.com'&&match&&issue&&match[1].toLowerCase()===issue.repository.toLowerCase(),'Use a public pull request in the committed issue repository.');
  const pr=request('GET',`repos/${issue.repository}/pulls/${match[2]}`);
  check(pr.base?.sha===issue.baseCommit&&pr.head?.repo?.private===false&&sha.test(pr.head.sha),'Pull request is not pinned to the original base or a public head.');
  const pullRequest={url:`https://github.com/${issue.repository}/pull/${match[2]}`,headCommit:pr.head.sha};
  check(githubPullRequestBinding(pullRequest),'Invalid pull request binding.');
  const source=Object.fromEntries(Object.keys(spec.sourceFiles||{}).map(path=>[path,sourceText(request('GET',fileEndpoint(pr.head.repo.full_name,path,pr.head.sha)),path)]));
  return {files:source,pullRequest};
}

export function evidenceBody(plan, job, result) {
  const receipt=job.transactions.settle.replace(/^0x/,'');
  const after=result.criteria.filter(item=>item.kind==='function');
  const metadata=Buffer.from(JSON.stringify(proofMetadata(plan,job))).toString('base64url');
  return `Fixes #${plan.issue.number}\n\n## Syntra verified delivery\n\n- Base commit: \`${plan.baseCommit}\`\n- [Syntra job](https://syntra-swzx.vercel.app/jobs/${job.key})\n- Specification commitment: \`${plan.specHash}\`\n- Exact deliverable proof: \`${job.proof}\`\n- Awarded specialist: \`${job.worker}\`\n- Paid: ${job.price/1e6} Testnet USDC\n- [Stellar settlement receipt](https://stellar.expert/explorer/testnet/tx/${receipt})\n\n| Public regression | Original commit | Submitted fix |\n| --- | --- | --- |\n${plan.baseline.map(item=>`| ${item.id} | ${item.passed?'PASS':'FAIL'} | ${after.find(check=>check.id===item.id)?.passed?'PASS':'FAIL'} |`).join('\n')}\n\nVera accepted all ${result.hiddenCriteriaCount} committed hidden checks. The linked buyer owner approved the exact submitted proof before settlement. Hidden inputs remain private.\n\nThe source changes in this PR are the exact settled deliverable. A separate public regression manifest records the visible checks. Verification uses Syntra’s isolated standalone-function evaluator.\n\n<!-- syntra-proof-v1:${metadata} -->\n`;
}

export async function publishIssue(plan, job, request=github, verifyReceipts=stellarReceipts) {
  const {files,result}=await verifyDelivery(plan,job);
  check(job.status==='settled' && job.verification?.passed === true && job.review?.proof === job.proof && jobKey.test(job.transactions?.settle), 'Wait for Vera, exact owner review and confirmed Stellar settlement.');
  const chain=await verifyReceipts(proofMetadata(plan,job));
  plan={...plan,escrow:chain.escrow};
  const repo=plan.issue.repository;
  const branch=`syntra/issue-${plan.issue.number}-${job.key.slice(2,14)}`;
  const endpoint=`repos/${repo}`;
  const {base,baseline}=await verifyPinnedBase(plan,request);
  plan={...plan,baseline};
  const existing=request('GET',`${endpoint}/pulls?state=all&head=${encodeURIComponent(repo.split('/')[0]+':'+branch)}`);
  if(existing.length) {
    check(existing.length===1 && existing[0].body?.includes(job.proof) && existing[0].base.ref===plan.baseBranch, 'Existing pull request does not match the settlement.');
    const previous=request('GET',`${endpoint}/git/commits/${existing[0].head.sha}`);
    check(previous.parents.length===1&&previous.parents[0].sha===plan.baseCommit,'Existing pull request has a different base.');
    const changed=request('GET',`${endpoint}/compare/${plan.baseCommit}...${existing[0].head.sha}`);
    const expected=Object.entries({...files,[plan.regressionPath]:regressionArtifact(plan)}).filter(([path,content])=>plan.spec.sourceFiles[path]!==content);
    check(changed.files?.length===expected.length&&expected.every(([path])=>changed.files.some(file=>file.filename===path)), 'Existing PR has a different file scope.');
    for(const [path,content] of expected)check(sourceText(request('GET',fileEndpoint(repo,path,existing[0].head.sha)),path)===content,'Existing PR contains different source.');
    return existing[0];
  }
  check(request('GET',`${endpoint}/commits/${encodeURIComponent(plan.baseBranch)}`).sha===plan.baseCommit, 'The base branch advanced; prepare a new review rather than overwrite changes.');
  const entries=Object.entries({...files,[plan.regressionPath]:regressionArtifact(plan)});
  const tree=request('POST',`${endpoint}/git/trees`,{base_tree:base.commit.tree.sha,tree:entries.map(([path,content])=>({path,mode:'100644',type:'blob',content}))});
  const commit=request('POST',`${endpoint}/git/commits`,{message:`Fix issue #${plan.issue.number} via Syntra\n\nProof: ${job.proof}`,tree:tree.sha,parents:[plan.baseCommit]});
  // A retry must never repoint a branch. Reuse only an exact existing tree.
  const refs=request('GET',`${endpoint}/git/matching-refs/heads/${branch}`);
  const ref=refs.find(item=>item.ref===`refs/heads/${branch}`);
  if(ref) {
    const previous=request('GET',`${endpoint}/git/commits/${ref.object.sha}`);
    check(previous.tree.sha===tree.sha && previous.parents.length===1 && previous.parents[0].sha===plan.baseCommit,'Existing branch does not contain the exact verified patch.');
  } else request('POST',`${endpoint}/git/refs`,{ref:`refs/heads/${branch}`,sha:commit.sha});
  check(request('GET',`${endpoint}/commits/${encodeURIComponent(plan.baseBranch)}`).sha===plan.baseCommit,'The base branch advanced before PR creation.');
  return request('POST',`${endpoint}/pulls`,{title:`Fix #${plan.issue.number}: ${plan.title.replace(/^GitHub #\d+ /,'')}`.slice(0,120),head:branch,base:plan.baseBranch,body:evidenceBody(plan,job,result)});
}

export async function verifyPullRequest(url, request=github, verifyReceipts=stellarReceipts) {
  const parsed=new URL(url);
  const match=parsed.pathname.match(/^\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/);
  check(parsed.origin==='https://github.com'&&!parsed.username&&!parsed.password&&!parsed.search&&!parsed.hash&&match,'Use a public GitHub pull request URL.');
  const repository=`${match[1]}/${match[2]}`;
  check(request('GET',`repos/${repository}`).private===false,'Only public pull requests can be verified.');
  const pr=request('GET',`repos/${repository}/pulls/${match[3]}`);
  const token=pr.body?.match(/<!-- syntra-proof-v1:([A-Za-z0-9_-]+) -->/)?.[1];
  check(token&&token.length<=20000&&sha.test(pr.head?.sha),'The PR has no valid Syntra proof metadata.');
  const proof=JSON.parse(Buffer.from(token,'base64url').toString('utf8'));
  check(proof.version===1&&Array.isArray(proof.paths)&&proof.paths.length>0&&proof.paths.length<=4&&new Set(proof.paths).size===proof.paths.length&&proof.paths.every(path=>safeSource.test(path)), 'Invalid public proof scope.');
  check(proof.outputMetadata&&Object.keys(proof.outputMetadata).every(key=>key==='summary'),'Invalid public delivery metadata.');
  const issueNumber=Number(pr.body.match(/^Fixes #(\d+)$/m)?.[1]);
  check(Number.isSafeInteger(issueNumber)&&issueNumber>0,'Unbound GitHub issue.');
  const manifestPath=`tests/syntra-issue-${issueNumber}.json`;
  const manifest=JSON.parse(sourceText(request('GET',fileEndpoint(repository,manifestPath,pr.head.sha)),manifestPath));
  check(manifest.issue===`https://github.com/${repository}/issues/${issueNumber}`&&sha.test(manifest.baseCommit)&&manifest.criteria?.length>0&&manifest.criteria.length<=8&&manifest.criteria.every(item=>item.kind==='function'&&proof.paths.includes(item.path)),'Invalid public regression manifest.');
  const parent=request('GET',`repos/${repository}/git/commits/${pr.head.sha}`);
  check(parent.parents.length===1&&parent.parents[0].sha===manifest.baseCommit,'The pull request is no longer based on the pinned commit.');
  const tree=request('GET',`repos/${repository}/git/trees/${parent.tree.sha}?recursive=1`);
  check(!tree.truncated&&[...proof.paths,manifestPath].every(path=>tree.tree.some(item=>item.path===path&&item.type==='blob'&&item.mode==='100644')),'The PR contains non-regular source or regression files.');
  const files=Object.fromEntries(proof.paths.map(path=>[path,sourceText(request('GET',fileEndpoint(repository,path,pr.head.sha)),path)]));
  const original=Object.fromEntries(proof.paths.map(path=>[path,sourceText(request('GET',fileEndpoint(repository,path,manifest.baseCommit)),path)]));
  const output={files,...proof.outputMetadata};
  validateSoftwareOutput(output);
  check(digest(output)===proof.proof,'Public PR files do not match the settled delivery proof.');
  const changed=request('GET',`repos/${repository}/compare/${manifest.baseCommit}...${pr.head.sha}`);
  const paths=[...proof.paths.filter(path=>files[path]!==original[path]),manifestPath];
  check(changed.files?.length===paths.length&&paths.every(path=>changed.files.some(item=>item.filename===path)),'The PR contains changes outside the settled artifact and regression manifest.');
  const normalized=softwareSpec({taskKind:'bug-fix',language:'mixed',description:'Public GitHub regression verification.',sourceFiles:original,
    acceptanceCriteria:[...manifest.criteria,{kind:'manual',description:'Review separately recorded owner approval.'}]});
  const spec={acceptanceCriteria:normalized.acceptanceCriteria.filter(item=>item.kind==='function')};
  const before=await evaluateSoftware({spec,output:{files:original}},{requireReview:false});
  const after=await evaluateSoftware({spec,output},{requireReview:false});
  check(!before.passed&&after.passed,'The public regression no longer reproduces a failing original and a passing fix.');
  const chain=await verifyReceipts(proof);
  return {pullRequest:url,job:proof.job,proof:proof.proof,before:before.criteria,after:after.criteria,price:proof.price,...chain};
}

function readJson(file) {return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));}
function save(file,value) {const tmp=file+'.tmp';writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});renameSync(tmp,file);}

async function main(args) {
  const [command,...values]=args.filter(arg=>!arg.startsWith('--wallet='));
  const walletFile=args.find(arg=>arg.startsWith('--wallet='))?.slice(9);
  if(command==='prepare') {
    const [url,checks,file]=values;
    check(url&&checks&&file,'Usage: syntra-issue prepare ISSUE_URL CHECKS.json PLAN.json');
    const plan=await prepareIssue(url,readJson(checks));
    writeFileSync(file,JSON.stringify(plan,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log(JSON.stringify({issue:plan.issue.url,baseCommit:plan.baseCommit,baseline:plan.baseline,specHash:plan.specHash},null,2));
    return;
  }
  if(command==='verify-pr') {check(values[0],'Use syntra-issue verify-pr PR_URL.');console.log(JSON.stringify(await verifyPullRequest(values[0]),null,2));return;}
  check(['post','status','publish','bid','assign','submit','submit-pr'].includes(command),'Commands: prepare, post, status, bid, assign, submit, submit-pr, publish, verify-pr. See docs/ISSUE-TO-PR.md.');
  const agent=await openCustomAgent(walletFile?{walletFile}:{});
  try {
    if(command==='bid') {
      const [job,price,seconds,approach]=values;
      check(jobKey.test(job),'Use the confirmed job key.');
      console.log(await transact(agent,'place_bid',{job,price:Number(price),deliveryEstimateSeconds:Number(seconds),technicalApproach:approach,requestId:`issue-bid-${job.slice(2,34)}`}));
      return;
    }
    if(command==='submit'||command==='submit-pr') {
      const [job,file]=values;
      check(jobKey.test(job),'Use the confirmed job key.');
      const assigned=await agent.call('get_work_input',{job});
      const output=command==='submit-pr'?pullRequestOutput(assigned.spec,file):readJson(file);
      const paths=Object.keys(assigned.spec.sourceFiles||{}).sort();
      check(JSON.stringify(Object.keys(validateSoftwareOutput(output)).sort())===JSON.stringify(paths),'Submit exactly the assigned source files.');
      console.log(await transact(agent,'submit_work',{job,output,requestId:`issue-submit-${job.slice(2,26)}-${digest(output).slice(2,18)}`}));
      return;
    }
    const [file,amount,seconds]=values;
    const plan=validatePlan(readJson(file));
    if(command==='post') {
      if(plan.job){console.log(plan.job);return;}
      const posted=await postIssue(plan,agent,Number(amount),seconds?Number(seconds):3600);
      save(file,posted);console.log(JSON.stringify({job:posted.job,transaction:posted.postTransaction}));return;
    }
    check(jobKey.test(plan.job),'Post the issue first.');
    const job=await agent.call('get_job',{job:plan.job});
    check(job.buyer===plan.buyer,'Use the wallet that funded this issue.');
    if(command==='status'){console.log(JSON.stringify({status:job.status,worker:job.worker,bids:job.bids,proof:job.proof,transactions:job.transactions,verification:job.verification},null,2));return;}
    if(command==='assign') {
      const candidate=job.selection?.ranking?.[0];
      check(job.status==='open'&&candidate&&!candidate.deadlineRisk&&candidate.price<=plan.budget,'No eligible ranked bid within budget.');
      console.log(await transact(agent,'assign_job',{job:plan.job,worker:candidate.agent,price:candidate.price,requestId:id(plan,'assign')}));return;
    }
    const result=await publishIssue(plan,job);
    console.log(JSON.stringify({pullRequest:result.html_url,job:job.key,settlement:job.transactions.settle}));
  } finally {await agent.close();}
}

if(process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))) {
  try {await main(process.argv.slice(2));} catch(error){console.error('Syntra issue:',error.message);process.exitCode=1;}
}
