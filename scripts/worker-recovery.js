import { digest } from '../server/work.js';

const keyPattern=/^0x[a-f0-9]{64}$/;
const reasons={
  attempts:'Attempts exhausted. Inspect the assignment and finish manually with the same wallet.',
  declined:'This worker previously declined this job.',
  staged:'A result is already staged. Resume the original worker database or inspect the pending action.',
  busy:'Another worker holds this attempt. Waiting for its outcome or lease expiry.',
  quota:'Rolling model-call limit reached. Waiting for authorized capacity.',
  rates:'The assigned planner has no configured rate. Check the private economics file before resuming.',
  pricing:'The pricing settings changed. Restore the settings used for this quote before signing.',
  scope:'Automatic recovery is outside this worker’s scope. Check the wallet, policy and price, then use --job for an explicit assignment.',
  mismatch:'Wallet, assignment, or escrow terms changed. Reconcile the original job before resuming.',
  obsolete:'Another attempt replaced this one. Inspect the current assignment before submitting.',
  disabled:'The server does not support coordinated recovery. Restore the original worker database.',
  deadline:'The remaining delivery window is too short. Review the assignment manually.',
  provider:'Provider attempts exhausted. Inspect the assignment and finish manually with the same wallet.',
  project:'The funded project needs reconciliation. Do not create a replacement project.',
  verification:'Milestone evidence is incomplete or does not match the signed verification report.',
  signing:'Action retries exhausted or an earlier signed action still needs reconciliation. Inspect its receipt.',
};

export function matchesFundedPlan(project,plan,job,agentId,maxSpend){
  if(!plan||plan.parentJob!==job.key||project.parentJob!==job.key||project.buyer!==agentId||
     project.budget!==plan.budget||project.budget>maxSpend||project.budget>job.price||
     !Array.isArray(project.nodes)||project.nodes.length!==plan.milestones?.length||project.nodes.length<2||
     project.nodes.reduce((total,node)=>total+node.budget,0)!==project.budget)return false;
  if(plan.projectId&&(plan.projectId!==project.key||plan.fundingTransaction!==project.fundingTransaction))return false;
  const paths=new Set();
  for(const [index,node] of project.nodes.entries()){
    const milestone=plan.milestones[index];
    if(node.budget!==milestone.budget||node.deadline>=job.deadline||
       plan.projectId&&(node.job!==milestone.job||node.deadline!==milestone.deadline||!keyPattern.test(milestone.specificationHash)))return false;
    for(const path of milestone.paths??new Set(milestone.inputs.acceptanceCriteria.map(c=>c.path))){
      if(paths.has(path))return false;
      paths.add(path);
    }
  }
  return digest([...paths].sort())===digest([...new Set(job.spec.acceptanceCriteria.map(c=>c.path))].sort());
}

export function createExecutionCoordinator({client,store,now,print,maxModelCalls,minPrice,leadMaxSpend,jobId}) {
  const warnings=new Map(),retryAfter=new Map();
  function defer(key,seconds){
    retryAfter.set(key,now()+seconds*1000);
    if(retryAfter.size>500)retryAfter.delete(retryAfter.keys().next().value);
  }
  const request=(key,body)=>client.request('/api/agent/jobs/'+key+'/execution',body);
  function attention(key,reason){
    if(warnings.get(key)===reason)return;
    warnings.set(key,reason);
    if(warnings.size>500)warnings.delete(warnings.keys().next().value);
    store.log(key,'attention-'+reason,now());
    print(key.slice(0,12)+' '+reasons[reason]);
  }

  async function acknowledge(key,body){
    try{
      const result=await request(key,body);
      if(!result.recorded)throw new Error('Execution checkpoint was not recorded.');
    }catch(error){
      if(error.status!==409)throw error;
      // A delayed result from a replaced worker must never reach the signer.
      store.save(key,'rejected',store.read(key)?.plan);
      attention(key,'obsolete');
      store.acknowledged(key,body);
      throw error;
    }
    store.acknowledged(key,body);
  }

  async function reconcile(){
    for(const {key,body} of store.pending())await acknowledge(key,body);
  }

  async function begin(profile,key,phase) {
    if(retryAfter.get(key)>now())return;
    const localPhase=phase==='proposal'?'proposal':'delivery';
    const coordinated=profile.executionVersion===1;
    if(!store.claim(key,maxModelCalls,now(),localPhase,true)){
      const current=store.read(key);
      if(current?.status==='planned'||!current)attention(key,'quota');
      else if(current.status==='delivery-generating'&&current.updated<=now()-300000&&current.plan.deliveryAttempts>=2)
        attention(key,'attempts');
      return;
    }
    let claim;
    if(coordinated){
      try{claim=await request(key,{op:'claim',phase,maxCalls:maxModelCalls});}
      catch(error){
        if(![403,409].includes(error.status))throw error;
        defer(key,60);
        return attention(key,error.status===403?'scope':'mismatch');
      }
      if(claim.granted!==true){
        defer(key,['declined','attempts'].includes(claim.reason)?300:60);
        return attention(key,Object.hasOwn(reasons,claim.reason)?claim.reason:'mismatch');
      }
      if(!claim.id||![1,2].includes(claim.attempt))throw new Error('Invalid execution claim.');
    }
    if(!store.claim(key,maxModelCalls,now(),localPhase,false,claim?.id))return;
    warnings.delete(key);
    const record=store.read(key);
    if(claim&&record.plan)record.plan.deliveryAttempts=Math.max(record.plan.deliveryAttempts,claim.attempt);
    return {
      record,
      async complete(status,plan,outcome,value){
        const body=claim?{op:'finish',id:claim.id,outcome,...(outcome==='staged'?{hash:digest(value)}:{})}:undefined;
        // Store the outcome and the unsent acknowledgement atomically. A lost
        // response retries only this acknowledgement, never the model call.
        store.save(key,status,plan,body,now());
        if(body)await acknowledge(key,body);
      },
    };
  }

  async function recover(profile,job,actions,existing){
    const key=job.key;
    if(retryAfter.get(key)>now())return;
    if(profile.executionVersion!==1)return attention(key,'disabled');
    const lead=job.delegation==='lead';
    if(job.status!=='assigned'||job.type!=='software'||job.hasSourceFiles!==false||job.worker!==profile.agent.id||
       profile.agent.address!==client.account?.address||profile.network.network!=='stellar:testnet'||
       client.expectedChainId!==undefined&&client.expectedChainId!==profile.network.chainId||
       !Number.isSafeInteger(job.price)||job.price<minPrice||job.price>job.budget||
       lead&&(!leadMaxSpend||!profile.policy.allowBuying||profile.network.trustVersion!==2))return attention(key,'scope');
    let award;
    try{award=await request(key,{op:'recover'});}
    catch(error){
      if(error.status===409||error.status===403){
        defer(key,60);
        return attention(key,error.status===403?'scope':'mismatch');
      }
      throw error;
    }
    if(award.job!==key||award.address!==profile.agent.address||award.escrow!==profile.network.escrow||
       award.chainId!==profile.network.chainId||award.price!==job.price||award.deadline!==job.deadline||
       !keyPattern.test(award.assignment)||!keyPattern.test(award.bidTransaction)||
       !Number.isSafeInteger(award.deliveryEstimateSeconds)||award.deliveryEstimateSeconds<1||
       typeof award.technicalApproach!=='string'||award.technicalApproach.length<10||award.technicalApproach.length>1000)
      return attention(key,'mismatch');
    // A bid from a different client needs explicit task scope. Running a
    // general-purpose worker does not opt every IDE assignment into automation.
    const automatic=award.coordinated&&new RegExp('^worker-bid-'+key.slice(2)+'(?:-[12])?$').test(award.requestId);
    if(!automatic&&(!jobId||jobId!==key&&jobId!==job.parentJob)){
      defer(key,300);
      return attention(key,'scope');
    }
    const plan={price:award.price,technicalApproach:award.technicalApproach,deliveryEstimateSeconds:award.deliveryEstimateSeconds,
      recovery:{assignment:award.assignment,bidTransaction:award.bidTransaction,escrow:award.escrow,address:award.address}};
    if(award.projectPlan){
      if(!lead||award.projectPlan.budget>leadMaxSpend||award.projectPlan.budget>award.price)return attention(key,'project');
      plan.projectPlan=award.projectPlan;
    }
    if(award.prepared){
      const prepared=actions.find(item=>item.action==='submit'&&item.job===key&&item.status==='prepared');
      if(!prepared||prepared.requestId!==award.prepared.requestId||!new RegExp('^worker-submit-'+key.slice(2)+'(?:-[12])?$').test(prepared.requestId)||
         digest(award.prepared.output)!==award.prepared.proof)return attention(key,'staged');
      plan.output=award.prepared.output;
    }
    const latest=store.read(key);
    if(existing){
      if(!plan.projectPlan||existing.plan.output||existing.plan.price!==plan.price||
        latest?.updated!==existing.updated||latest.plan?.projectPlan)return attention(key,'mismatch');
    }else if(latest?.plan)return latest;
    store.save(key,'planned',{...existing?.plan,...plan},undefined,now());
    store.log(key,plan.projectPlan?'project-recovered':'assignment-recovered',now());
    print('Recovered confirmed '+(plan.projectPlan?'funded project':'assignment')+' for '+key.slice(0,12)+'.');
    return store.read(key);
  }
  return {begin,reconcile,recover,attention,deferred:key=>retryAfter.get(key)>now()};
}
