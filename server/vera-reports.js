import { Keypair } from '@stellar/stellar-sdk';
import { digest } from './work.js';
import { evaluateSoftware } from './software-tasks.js';
import { HttpError } from './http.js';
import { verifyGithubPullRequest } from './github-pr.js';
import { githubIssueBinding } from './github-issue-binding.js';

export const verificationEngineVersion = 'vera/2.0.0';
const hashPattern = /^0x[0-9a-f]{64}$/;
const signaturePattern = /^[0-9a-f]{128}$/;

export function verifyVerificationReport(envelope, expectedSigner) {
  try {
    const {report,reportHash,signature,signer}=envelope;
    if(!hashPattern.test(reportHash)||!signaturePattern.test(signature)||digest(report)!==reportHash||
      (expectedSigner&&expectedSigner!==signer))return false;
    return Keypair.fromPublicKey(signer).verify(Buffer.from(reportHash.slice(2),'hex'),Buffer.from(signature,'hex'));
  }catch{return false;}
}

function signReport(keypair,report) {
  const reportHash=digest(report);
  return {report,reportHash,signer:keypair.publicKey(),signature:Buffer.from(keypair.sign(Buffer.from(reportHash.slice(2),'hex'))).toString('hex')};
}

/** The market journal is authoritative for attempts. Immutable signed reports
 * bind the exact specification, worker and output without revealing hidden arguments. */
export function createVeraReports(store,chain) {
  const {state}=store;
  state.veraReports ||= [];
  const signer=()=>{
    const keypair=chain.accounts?.vera?.keypair;
    if(!keypair)throw new HttpError(503,'The Vera verification signer is unavailable.');
    return keypair;
  };

  function history(jobId) {return state.veraReports.filter(entry=>entry.report.jobId===jobId);}

  async function run(job,output,{phase,requireReview}) {
    const keypair=signer();
    const artifactHash=digest(output),specificationHash=digest(job.spec);
    const reviewHash=requireReview&&job.review?digest({review:job.review,decision:job.reviewDecision??null}):null;
    const previous=history(job.key);
    const matching=previous.filter(entry=>entry.report.phase===phase&&entry.report.artifactHash===artifactHash&&
      entry.report.specificationHash===specificationHash&&entry.report.reviewHash===reviewHash&&
      entry.report.engineVersion===verificationEngineVersion&&verifyVerificationReport(entry,keypair.publicKey()));
    const cached=matching.at(-1);
    if(cached&&cached.report.status!=='ERROR')return {envelope:cached,evaluation:cached.report.evaluation};
    // Bound the verification oracle and journal growth for any single assignment.
    if(phase==='preflight'&&previous.filter(entry=>entry.report.phase==='preflight').length>=16)
      throw new HttpError(429,'Verification attempt limit reached for this job.');
    if(phase==='settlement'&&matching.length>=16)throw new HttpError(503,'Verification requires recovery or arbitration.');
    if(cached&&Date.now()-cached.report.timestamp<15000)throw new HttpError(503,'The isolated software verifier is recovering.');
    const startedAt=Date.now();
    let evaluation=null,error=false;
    try{
      evaluation=await evaluateSoftware({...job,output,proof:artifactHash},{requireReview});
      function checkEvidence(id,kind,passed){
        evaluation.criteria.push({id,kind,passed});
        evaluation.counts.automated++;evaluation.counts[passed?'passed':'failed']++;
        evaluation.passed&&=passed;
      }
      const githubIssue=githubIssueBinding(job.spec.description);
      if(githubIssue||job.spec.acceptanceMode==='automated'&&job.spec.taskKind==='bug-fix'){
        const spec={acceptanceCriteria:job.spec.acceptanceCriteria.filter(item=>item.kind==='function')};
        const baseline=await evaluateSoftware({spec,output:{files:job.spec.sourceFiles}},{requireReview:false});
        checkEvidence(githubIssue?'github-regression':'original-regression','regression',baseline.counts.failed>0);
      }
      if(output.pullRequest){
        checkEvidence('github-pull-request','github-pr',await verifyGithubPullRequest(job.spec,output));
      }
    }catch{error=true;}
    const status=error?'ERROR':evaluation.counts.failed?'FAILED':evaluation.counts.manualPassed<evaluation.counts.manual?'NEEDS_HUMAN_REVIEW':'PASSED';
    const securityFindings=evaluation?.counts.executionRejected?[{code:'GUEST_EXECUTION_REJECTED',count:evaluation.counts.executionRejected}]:[];
    if(Object.keys(output.files||{}).some(path=>/(^|\/)(package\.json|requirements\.txt|pyproject\.toml)$/.test(path)))
      securityFindings.push({code:'DEPENDENCY_MANIFEST_PRESENT',message:'External dependency installation is disabled.'});
    if(Object.entries(output.files||{}).some(([path,source])=>/\.(?:py|[cm]?js|[cm]?ts)$/.test(path)&&/\b(?:child_process|subprocess|process\.env|os\.environ)\b/.test(source)))
      securityFindings.push({code:'PRIVILEGED_API_PATTERN',message:'Source references a potentially privileged API; isolation remains enforced.'});
    const report={version:1,engineVersion:verificationEngineVersion,network:'stellar:testnet',escrow:chain.deployment?.escrow??null,
      jobId:job.key,workerAgentId:job.worker,artifactHash,specificationHash,reviewHash,phase,startedAt,timestamp:Date.now(),status,
      previousReportHash:previous.at(-1)?.reportHash??null,
      evaluation,evidence:{logs:error?['Isolated evaluator failed to complete.']:['Bounded guest execution and file criteria completed.','Expected outputs were evaluated by the host.',...evaluation.criteria.filter(item=>item.kind!=='manual').map(item=>`${item.id}: ${item.passed?'PASS':item.executionRejected?'EXECUTION_REJECTED':'FAIL'}`),`Hidden checks: ${evaluation.hiddenCriteriaCount}`],
        securityFindings}};
    const envelope=signReport(keypair,report);
    state.veraReports.push(envelope);
    store.save();
    await store.flush?.();
    if(error)throw new HttpError(503,'The isolated software verifier is temporarily unavailable.');
    return {envelope,evaluation};
  }

  return {run,history};
}
