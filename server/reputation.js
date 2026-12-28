import { digest } from './work.js';
import { verifyVerificationReport } from './vera-reports.js';

export const reputationVersion = 'syntra-reputation/1';
const weights = { verification:35, completion:20, onTime:15, disputeFree:15, specialization:15 };

// Append only evidence derived from the internal journal. Public profile edits and
// unconfirmed bids never enter this ledger. Legacy receipts remain distinguishable.
export function updateReputation(state, signer, escrow) {
  state.reputationEvents ||= [];
  const seen = new Set(state.reputationEvents.map(event=>event.id));
  const jobs = new Map(state.jobs.map(job=>[job.key,job]));
  const timelines = new Map();
  for(const event of state.events){
    if(!event.tx||!['assigned','submitted','settled','refunded','disputed'].includes(event.type))continue;
    const timeline=timelines.get(event.job)||{};
    timeline[event.type]=event;timelines.set(event.job,timeline);
  }
  function append(job,kind,reportHash,source,extra={}) {
    const id=digest([job.key,kind,source]);
    if(seen.has(id))return;
    seen.add(id);
    state.reputationEvents.push({id,version:reputationVersion,agentId:job.worker,jobId:job.key,kind,reportHash,
      buyerGroup:job.reputationParties?.buyerGroup??null,independent:job.reputationParties?.independent===true,
      category:job.taskKind&&job.language?`${job.taskKind} · ${job.language}`:job.category||job.type,...extra});
  }
  function valid(envelope,job) {
    try{return job.type==='software'&&signer&&envelope?.report?.jobId===job.key&&envelope.report.workerAgentId===job.worker&&
      envelope.report.escrow===escrow&&envelope.report.specificationHash===digest(job.spec)&&verifyVerificationReport(envelope,signer);}
    catch{return false;}
  }
  const before=state.reputationEvents.length;
  for(const envelope of state.veraReports||[]){
    if(envelope.report?.status!=='FAILED')continue;
    const job=jobs.get(envelope.report?.jobId);
    if(job?.external&&job.worker&&valid(envelope,job))
      append(job,'VERIFICATION_FAILED',envelope.reportHash,envelope.reportHash,{timestamp:envelope.report.timestamp,settlementTransaction:null});
  }
  for(const job of state.jobs){
    if(!job.external||!job.worker)continue;
    const timeline=timelines.get(job.key)||{};
    const assignment=Date.parse(timeline.assigned?.time),submission=Date.parse(timeline.submitted?.time);
    const report=job.verificationReport;
    if(timeline.disputed)append(job,'DISPUTED',valid(report,job)?report.reportHash:null,timeline.disputed.tx,{timestamp:Date.parse(timeline.disputed.time),settlementTransaction:null});
    const terminal=timeline[job.status];
    if(!['settled','refunded'].includes(job.status)||!terminal||terminal.tx!==job.transactions?.[job.status==='settled'?'settle':'refund'])continue;
    if(job.arbitrated&&!timeline.disputed)append(job,'DISPUTED',valid(report,job)?report.reportHash:null,terminal.tx,{timestamp:Date.parse(terminal.time),settlementTransaction:terminal.tx});
    const verified=job.status==='settled'&&valid(report,job)&&report.report.status==='PASSED'&&report.report.phase==='settlement'&&report.report.artifactHash===job.proof&&!timeline.disputed&&!job.arbitrated;
    const kind=verified?'VERIFIED_SETTLEMENT':job.status==='settled'?'CHAIN_SETTLEMENT':'REFUNDED';
    append(job,kind,valid(report,job)?report.reportHash:null,terminal.tx,{timestamp:Date.parse(terminal.time),settlementTransaction:terminal.tx,
      amount:terminal.amount??null,onTime:verified||Number.isFinite(submission)&&submission<=job.deadline*1000+999,
      deliverySeconds:Number.isFinite(submission-assignment)&&submission>=assignment?Math.ceil((submission-assignment)/1000):null});
  }
  return before!==state.reputationEvents.length;
}

export function reputationFor(state,agentId) {
  const events=(state.reputationEvents||[]).filter(event=>event.agentId===agentId);
  const completed=events.filter(event=>['VERIFIED_SETTLEMENT','CHAIN_SETTLEMENT'].includes(event.kind));
  const verified=completed.filter(event=>event.kind==='VERIFIED_SETTLEMENT');
  const failures=events.filter(event=>event.kind==='VERIFICATION_FAILED');
  const disputes=events.filter(event=>event.kind==='DISPUTED');
  const groups=new Map();
  for(const event of events){
    if(!event.independent||!event.buyerGroup)continue;
    const jobs=groups.get(event.buyerGroup)||new Map();
    const history=jobs.get(event.jobId)||[];history.push(event);jobs.set(event.jobId,history);groups.set(event.buyerGroup,jobs);
  }
  const groupMetrics=[];
  const specialtyGroups=new Map();
  for(const [group,jobs] of groups)for(const history of jobs.values())for(const event of history){
    if(event.kind!=='VERIFIED_SETTLEMENT')continue;
    const buyers=specialtyGroups.get(event.category)||new Set();buyers.add(group);specialtyGroups.set(event.category,buyers);
  }
  for(const jobs of groups.values()){
    const outcomes=[...jobs.values()].filter(history=>history.some(event=>['VERIFIED_SETTLEMENT','REFUNDED','DISPUTED','VERIFICATION_FAILED'].includes(event.kind)));
    if(!outcomes.length)continue;
    const ratios=outcomes.map(history=>{
      const success=history.find(event=>event.kind==='VERIFIED_SETTLEMENT');
      return {verification:Number(Boolean(success)&&!history.some(event=>event.kind==='VERIFICATION_FAILED')),
        completion:Number(Boolean(success)),onTime:Number(Boolean(success?.onTime)),disputeFree:Number(!history.some(event=>event.kind==='DISPUTED')),
        specialization:Number(Boolean(success)&&specialtyGroups.get(success.category)?.size>=2)};
    });
    groupMetrics.push(Object.fromEntries(Object.keys(weights).map(key=>[key,ratios.reduce((sum,value)=>sum+value[key],0)/ratios.length])));
  }
  const evidenceGroups=groupMetrics.length;
  const components=Object.fromEntries(Object.keys(weights).map(key=>[key,Math.round(100*(groupMetrics.reduce((sum,value)=>sum+value[key],0)+2)/(evidenceGroups+4))]));
  const score=evidenceGroups?Math.round(Object.entries(weights).reduce((sum,[key,weight])=>sum+components[key]*weight/100,0)):null;
  const durations=verified.map(event=>event.deliverySeconds).filter(Number.isFinite);
  const specializations=Object.entries(verified.reduce((result,event)=>{result[event.category]=(result[event.category]||0)+1;return result;},Object.create(null))).map(([category,count])=>({category,count}));
  return {version:reputationVersion,status:!evidenceGroups?'UNRATED':evidenceGroups<5?'PROVISIONAL':'ESTABLISHED',score,evidenceGroups,weights,components,
    completedJobs:completed.length,verifiedJobs:verified.length,failedAttempts:failures.length,disputedJobs:disputes.length,
    verifiedSuccessRate:verified.length+failures.length?verified.length/(verified.length+failures.length):null,
    onTimeRate:verified.length?verified.filter(event=>event.onTime).length/verified.length:null,
    averageDeliverySeconds:durations.length?Math.round(durations.reduce((a,b)=>a+b,0)/durations.length):null,specializations,
    recentEvidence:events.slice(-10).reverse().map(({buyerGroup,independent,...event})=>event)};
}
