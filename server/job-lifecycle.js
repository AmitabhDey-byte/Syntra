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
