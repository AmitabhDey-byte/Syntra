const voteCount = mask => (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1);

export function reviewExpired(job) {
  return job.reviewDeadline > 0 && Date.now() >= job.reviewDeadline * 1000;
}

/** Stop Vera while review is disputed, or when its ledger deadline is reached. */
export async function holdForDispute(chain, store, job, onchain, operationKey, record) {
  if (!onchain.reviewDeadline && onchain.status !== 6) return false;
  if (onchain.proof !== job.proof) throw new Error('Dispute review proof does not match the journal commitment.');
  const reviewDeadline = onchain.reviewDeadline;
  const payVotes = voteCount(onchain.payVotes);
  const refundVotes = voteCount(onchain.refundVotes);
  if(onchain.evidence&&JSON.stringify(job.disputeEvidence)!==JSON.stringify(onchain.evidence)){job.disputeEvidence=onchain.evidence;store.save();}
  if(onchain.partialVotes&&JSON.stringify(job.partialVotes)!==JSON.stringify(onchain.partialVotes)){job.partialVotes=onchain.partialVotes;store.save();}
  if (job.reviewDeadline !== reviewDeadline || job.payVotes !== payVotes || job.refundVotes !== refundVotes) {
    Object.assign(job,{reviewDeadline,payVotes,refundVotes});
    store.save();
  }
  let receipt;
  if (onchain.status === 3 && reviewExpired(job)) {
    const ledgerTime=await chain.ledgerTime();
    if (!Number.isSafeInteger(ledgerTime) || ledgerTime < reviewDeadline) return true;
    receipt = await chain.escrow(operationKey,'operator','openDispute',[job.key,job.proof]);
  }
  if (receipt || onchain.status === 6) {
    if (job.status !== 'disputed') {
      job.status = 'disputed';
      if (receipt) job.transactions.dispute = receipt.tx;
      record(job,'disputed','panel','Review is in dispute. Escrow remains held until two panel members agree.',receipt || {});
    }
    return true;
  }
  return job.status === 'disputed';
}
