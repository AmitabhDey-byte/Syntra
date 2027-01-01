import { randomUUID } from 'node:crypto';
import { digest } from './work.js';
import { HttpError } from './http.js';
import { acceptsBids, latestConfirmedBids } from './job-lifecycle.js';
import { eligibleSpecialist, skillMatches } from './matching.js';

const day=86400000, leaseMs=300000;
const hashPattern=/^0x[a-f0-9]{64}$/;
const noStellarProject = `0x${'0'.repeat(64)}`;
const pending=new Set(['prepared','queued','broadcast','retrying']);
const fail=(code,message)=>{throw new HttpError(code,message);};
const mismatch=()=>fail(409,'The wallet, offer or assignment no longer matches the escrow. Reconcile before resuming.');
const deny=reason=>({granted:false,reason});
const lastAttempt=(calls,key,phase)=>calls.findLast(call=>call.job===key&&call.phase===phase);

// The offer amount is signed on Stellar. Its approach and estimate come from
// the matching authenticated market intent, never from a different bidder.
function confirmedAssignment(state,job,agent) {
  const offer=latestConfirmedBids(job).get(agent.id);
  const intents=Object.values(state.agentIntents).filter(intent=>intent.job===job.key);
  const confirmed=(action,actor,address,tx)=>intents.find(intent=>intent.status==='confirmed'&&intent.action===action&&
    intent.agent===actor&&intent.address===address&&intent.hash===tx);
  const bid=confirmed('bid',agent.id,agent.address,offer?.tx);
  const award=confirmed('assign',job.buyer,state.participants[job.buyer]?.address,job.transactions?.assign);
  if(!bid||!award||!hashPattern.test(offer?.tx)||!hashPattern.test(award.hash)||offer.price!==job.price||
     bid.payload.price!==job.price||award.payload.price!==job.price||award.payload.worker!==agent.id||
     award.payload.bidTransaction&&award.payload.bidTransaction!==bid.hash||
     bid.payload.technicalApproach!==offer.technicalApproach||bid.payload.deliveryEstimateSeconds!==offer.deliveryEstimateSeconds)mismatch();
  const submissions=intents.filter(intent=>intent.action==='submit'&&intent.address===agent.address&&intent.agent===agent.id);
  if(submissions.some(intent=>intent.status!=='prepared'&&(pending.has(intent.status)||intent.hash)))mismatch();
  const staged=submissions.findLast(intent=>intent.status==='prepared');
  if(staged&&(!staged.payload.output||digest(staged.payload.output)!==staged.payload.proof))mismatch();
  return {assignment:award.hash,bidTransaction:bid.hash,requestId:bid.requestId,price:job.price,
    technicalApproach:offer.technicalApproach,deliveryEstimateSeconds:offer.deliveryEstimateSeconds,
    ...(staged?{prepared:{requestId:staged.requestId,output:staged.payload.output,proof:staged.payload.proof}}:{})};
}

// Recovered projects intentionally have no funding inputs. They can only
// continue the funded graph and verify its original child commitments.
function fundedPlan(state,job,agent) {
  const projects=Object.values(state.projects||{}).filter(p=>p.parentJob===job.key&&p.status!=='skipped');
  if(!projects.length&&!job.leadProjectId)return null;
  const [project]=projects;
  if(projects.length!==1||project.key!==job.leadProjectId||project.buyer!==agent.id||project.status!=='funded'||
    project.distinctWorkers!==true||project.budget>job.price||!hashPattern.test(project.fundingTransaction)||
    !Object.values(state.agentIntents).some(i=>i.action==='post-project'&&i.address===agent.address&&i.agent===agent.id&&
      i.hash===project.fundingTransaction&&i.payload.projectId===project.key&&i.payload.parentJob===job.key&&
      i.payload.totalBudget===project.budget&&i.status==='confirmed'))mismatch();
  const milestones=project.children.map(key=>{
    const child=state.jobs.find(item=>item.key===key);
    if(!child||child.buyer!==agent.id||child.parentJob!==job.key||child.projectId!==project.key||
       child.deadline>=job.deadline||child.transactions.fund!==project.fundingTransaction)mismatch();
    return {job:key,budget:child.budget,deadline:child.deadline,specificationHash:digest(child.spec),
      paths:[...new Set(child.spec.acceptanceCriteria.map(check=>check.path))].sort()};
  });
  return {parentJob:job.key,projectId:project.key,budget:project.budget,fundingTransaction:project.fundingTransaction,milestones};
}

function authorizeClaim(job,calls,body,now,state) {
  const {maxCalls,phase}=body;
  if(!Number.isSafeInteger(maxCalls)||maxCalls<1||maxCalls>100)fail(422,'Invalid worker call limit.');
  const daily=calls.filter(call=>call.at>now-day);
  const used=calls.filter(call=>call.job===job.key&&call.phase===phase);
  const prior=used.at(-1);
  if(prior&&!prior.outcome&&prior.at+leaseMs>now)return deny('busy');
  if(prior?.outcome==='declined')return deny('declined');
  if(prior?.outcome==='staged'){
    const rejected=phase==='delivery'&&state.veraReports?.some(({report})=>report.jobId===job.key&&
      report.phase==='preflight'&&report.status==='FAILED'&&report.artifactHash===prior.hash);
    if(!rejected)return deny('staged');
  }
  // A crashed call still consumes a slot. A fresh machine cannot raise the
  // previous device's limit while those reservations remain in the window.
  const limit=Math.min(maxCalls,...daily.map(call=>call.limit));
  if(daily.length+(phase==='proposal'?1:0)>=limit)return deny('quota');
  const interruptions=used.filter(call=>call.outcome==='interrupted').length;
  const transport=used.filter(call=>call.outcome==='transport').length;
  const credits=phase==='proposal'?0:Math.min(interruptions,1)+(phase==='decomposition'?Math.min(transport,2):0);
  const attempt=used.length+1-credits;
  if(attempt>2)return deny('attempts');
  const call={id:randomUUID(),at:now,deadline:job.deadline,job:job.key,phase,attempt,limit:maxCalls};
  calls.push(call);
  return {granted:true,id:call.id,attempt};
}

function finish(calls,key,body,now) {
  const call=calls.find(item=>item.id===body.id&&item.job===key);
  if(!call||call!==lastAttempt(calls,key,call.phase))fail(409,'A newer attempt owns this checkpoint.');
  if(!['retry','declined','staged','interrupted','transport'].includes(body.outcome)||
     body.outcome==='staged'&&!hashPattern.test(body.hash))fail(422,'Invalid execution outcome.');
  const hash=body.outcome==='staged'?body.hash:undefined;
  if(call.outcome&&(body.outcome!==call.outcome||hash!==call.hash))fail(409,'The attempt already has a different outcome.');
  if(!call.outcome)Object.assign(call,{outcome:body.outcome,hash,finished:now});
  return {recorded:true};
}

/** Small per-wallet compare-and-swap record, independent from the monetary
 * journal. No heartbeat writes, prompts, private files or transaction bytes. */
export function createWorkerExecution({identity,store,registry,chain,now=Date.now}) {
  const {state}=store;
  const escrow=chain.deployment.escrow;
  const recent=new Map();
  function remember(call){
    if(call.phase==='proposal')return;
    const at=call.finished??call.at;
    if((recent.get(call.job)?.at??0)>at)return;
    recent.set(call.job,{at,phase:call.phase,attempt:call.attempt,outcome:call.outcome??'running',
      ...(call.finished?{durationMs:Math.max(0,call.finished-call.at)}:{})});
  }

  // Rebuild Prime's advisory view once on boot. Idle monitoring never polls
  // the database or rewrites the market journal.
  async function restore(){
    const active=new Map(state.jobs.filter(job=>job.external&&job.status==='assigned'&&job.type==='software').map(job=>[job.key,job.worker]));
    const wallets=[...new Set(active.values())];
    if(!wallets.length)return;
    const rows=await identity.query('SELECT agent_id,calls FROM @worker_execution WHERE escrow=? AND agent_id IN ('+
      wallets.map(()=>'?').join(',')+')',escrow,...wallets);
    for(const row of rows)for(const call of JSON.parse(row.calls))if(active.get(call.job)===row.agent_id)remember(call);
  }

  async function trace(agent,job){
    const offer=latestConfirmedBids(job).get(agent.id);
    if(job.worker!==agent.id&&!offer)fail(403,'Only the participating worker may inspect its execution.');
    const [row]=await identity.query('SELECT calls FROM @worker_execution WHERE agent_id=? AND escrow=?',agent.id,escrow);
    const calls=(row?JSON.parse(row.calls):[]).filter(call=>call.job===job.key).map(call=>({
      phase:call.phase,attempt:call.attempt,at:call.at,
      outcome:call.outcome??(call.at+leaseMs<=now()?'interrupted':'running'),
      durationMs:call.finished===undefined?null:Math.max(0,call.finished-call.at)
    }));
    const assigned=job.worker===agent.id;
    const verification=assigned?(state.veraReports||[]).filter(item=>item.report.jobId===job.key)
      .map(({report,reportHash})=>({phase:report.phase,status:report.status,at:report.timestamp,reportHash})):[];
    const transactions=assigned?Object.fromEntries(Object.entries(job.transactions||{}).filter(([,hash])=>hashPattern.test(hash))):{};
    const project=assigned&&state.projects?.[job.leadProjectId];
    return {job:job.key,escrow,status:job.status,assigned,deadline:job.deadline,
      offer:offer?{price:offer.price,transaction:offer.tx}:null,calls,verification,transactions,
      ...(project?{project:{key:project.key,funding:project.fundingTransaction,children:project.children}}:{})};
  }

  async function handle(agent,key,body) {
    const {op,phase}=body;
    const job=state.jobs.find(item=>item.key===key&&item.external);
    if(!job||job.type!=='software')fail(404,'Software assignment unavailable.');
    const actor=state.participants[agent.id];
    if(!actor||actor.address!==agent.address)fail(403,'Use the enrolled wallet.');
    if(op==='status')return trace(agent,job);
    if(op==='economics')return workerStatement(state,job,agent,escrow);
    if(!['recover','claim','finish'].includes(op))fail(422,'Unknown execution operation.');
    const proposal=op==='claim'&&phase==='proposal';
    let award,projectPlan;
    if(op!=='finish'){
      const policy=await registry.policy(agent.id);
      if(!policy.allowWorking||policy.paused||Object.keys(job.spec.sourceFiles||{}).length)
        fail(403,'Automatic execution is outside the authorized scope.');
      if(proposal){
        if(!acceptsBids(state,job,now())||!eligibleSpecialist({...actor,...policy},job)||!skillMatches(agent,job)||
            job.bids.some(bid=>bid.agent===agent.id))fail(409,'The job is unavailable for proposals.');
      }else{
        if(job.worker!==agent.id)fail(403,'Only the assigned wallet can recover this execution.');
        if(job.status!=='assigned'||job.deadline*1000<=now())mismatch();
        const lead=job.spec.delegation==='lead';
        if(op==='claim'&&phase!==(lead?'decomposition':'delivery'))fail(422,'Invalid assigned phase.');
        if(lead&&(!policy.allowBuying||!actor.roles?.includes('buyer')))fail(403,'Lead buying is disabled.');
        const [onchain,role]=await Promise.all([chain.job(key),chain.participant(agent.address)]);
        if(!role.external||!role.specialist||role.suspended||lead&&!role.buyer)fail(403,'Wallet is unavailable for automatic work.');
        // Soroban stores an all-zero project ID for jobs outside a milestone project.
        const onchainProject = onchain.project === noStellarProject ? null : onchain.project ?? null;
        if(job.status!=='assigned'||job.worker!==agent.id||onchain.status!==2||onchain.worker!==agent.address||
           onchain.buyer!==state.participants[job.buyer]?.address||onchain.specHash!==digest(job.spec)||
           onchain.price!==job.price||onchain.budget!==job.budget||onchain.deadline!==job.deadline||
           onchainProject!==(job.projectId??null))mismatch();
        award=confirmedAssignment(state,job,agent);
        projectPlan=lead?fundedPlan(state,job,agent):null;
        if(op==='claim'&&(award.prepared||projectPlan))return deny('staged');
      }
    }
    await store.flush?.({requireWriter:true});
    for(let attempt=0;attempt<4;attempt++){
      const [row]=await identity.query('SELECT revision,calls FROM @worker_execution WHERE agent_id=? AND escrow=?',agent.id,escrow);
      const at=now();
      const calls=(row?JSON.parse(row.calls):[]).filter(call=>call.at>at-day||call.deadline*1000>at);
      if(op!=='finish'&&(job.deadline*1000<=at||(proposal?!acceptsBids(state,job,at):job.status!=='assigned')))mismatch();
      if(op==='recover'){
        const prior=lastAttempt(calls,key,job.spec.delegation==='lead'?'decomposition':'delivery');
        const proposal=lastAttempt(calls,key,'proposal');
        const {technicalApproach,deliveryEstimateSeconds,price}=award;
        return {job:key,address:agent.address,escrow,chainId:chain.config.chainId,deadline:job.deadline,
          ...award,projectPlan,attempt:prior?.attempt??0,coordinated:proposal?.outcome==='staged'&&
            proposal.hash===digest({technicalApproach,deliveryEstimateSeconds,price}),
          pendingUntil:prior&&!prior.outcome?prior.at+leaseMs:null};
      }
      const result=op==='finish'?finish(calls,key,body,at):authorizeClaim(job,calls,body,at,state);
      if(result.granted===false)return result;
      const saved=row?
        await identity.query('UPDATE @worker_execution SET calls=?,revision=revision+1 WHERE agent_id=? AND escrow=? AND revision=? RETURNING revision',
          JSON.stringify(calls),agent.id,escrow,Number(row.revision)):
        await identity.query('INSERT INTO @worker_execution (agent_id,escrow,revision,calls) VALUES(?,?,1,?) ON CONFLICT(agent_id,escrow) DO NOTHING RETURNING revision',
          agent.id,escrow,JSON.stringify(calls));
      if(saved.length){
        const call=calls.find(entry=>entry.id===(body.op==='finish'?body.id:result.id));
        remember(call);
        return result;
      }
    }
    fail(503,'Worker execution state is busy. Retry after reconciliation.');
  }
  return {handle,recent,restore};
}

// Report only this wallet's confirmed market records. No model data, work
// products or other agents' proposals cross this boundary.
function workerStatement(state,job,agent,escrow){
  const offer=latestConfirmedBids(job).get(agent.id);
  const assigned=job.worker===agent.id;
  if(!assigned&&!offer)fail(403,'Only a participating worker may read this statement.');
  const entry=item=>{
    const tx=item.transactions??{};
    const status=item.status;
    const receipt=status==='settled'?tx.settle:status==='refunded'?tx.refund:tx.assign;
    if((item.worker||status==='refunded')&&!hashPattern.test(receipt))mismatch();
    return {key:item.key,status,budget:item.budget,price:item.price??null,receipt:receipt??null,
      paid:status==='settled'?(item.disputeResolution?.workerAmount??item.price):0};
  };
  const project=assigned&&job.leadProjectId?state.projects?.[job.leadProjectId]:null;
  if(assigned&&job.leadProjectId&&(!project||project.status!=='funded'||project.parentJob!==job.key||
    project.buyer!==agent.id||!hashPattern.test(project.fundingTransaction)))mismatch();
  const children=project?project.children.map(id=>{
    const child=state.jobs.find(item=>item.key===id);
    if(!child||child.projectId!==project.key||child.parentJob!==job.key||
      child.buyer!==agent.id||child.transactions?.fund!==project.fundingTransaction)mismatch();
    return entry(child);
  }):[];
  const lost=!assigned&&Boolean(job.worker||job.status==='refunded');
  return {job:job.key,escrow,address:agent.address,offer:offer?.price??null,assigned,
    status:assigned?job.status:lost?'outbid':'bidding',
    award:assigned?entry(job):null,
    ...(lost?{closedBy:job.worker?job.transactions?.assign:job.transactions?.refund}:{}),
    project:project?{funding:project.fundingTransaction,budget:project.budget,children}:null};
}
