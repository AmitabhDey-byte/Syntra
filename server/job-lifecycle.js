const closingActions=new Set(['queued','broadcast','retrying']);

/** A submitted assignment closes the auction while its ledger result is pending. */
export function acceptsBids(state,job,now=Date.now()){
  return job?.status==='open'&&!job.biddingClosed&&job.deadline*1000>now&&
    !Object.values(state.agentIntents||{}).some(intent=>intent.job===job.key&&intent.action==='assign'&&closingActions.has(intent.status));
}

/** Contracts accept only decreasing bids from a wallet. The lowest confirmed
 * price is therefore the most recent offer, even with out-of-order receipts. */
export function latestConfirmedBids(job){
  const latest=new Map();
  for(const bid of job.bids||[]){
    if(bid.tx&&(!latest.has(bid.agent)||bid.price<latest.get(bid.agent).price))latest.set(bid.agent,bid);
  }
  return latest;
}

export function distinctWorkerProject(state, job){
  if(!job?.parentJob||!job.projectId)return null;
  const project=state.projects?.[job.projectId];
  return project?.distinctWorkers===true&&project.parentJob===job.parentJob&&project.children.includes(job.key)?project:null;
}

export function workerWallet(state, worker, address=state.participants?.[worker]?.address){
  return address?.toUpperCase()||worker;
}

/** Retain a sibling's wallet while its assignment is live or awaits finality. */
export function reservedSiblingWallets(state, job, now=Date.now()){
  const project=distinctWorkerProject(state,job);
  const reserved=new Set();
  if(!project)return reserved;
  const siblings=new Set(project.children.filter(key=>key!==job.key));
  for(const sibling of state.jobs){
    if(siblings.has(sibling.key)&&sibling.worker)reserved.add(workerWallet(state,sibling.worker));
  }
  for(const intent of Object.values(state.agentIntents||{})){
    if(intent.action==='assign'&&siblings.has(intent.job)&&intent.payload?.worker&&
      (closingActions.has(intent.status)||intent.status==='prepared'&&intent.expiresAt>now))
      reserved.add(workerWallet(state,intent.payload.worker));
  }
  return reserved;
}
