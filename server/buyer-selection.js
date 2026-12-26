import { latestConfirmedBids } from './job-lifecycle.js';
import { HttpError } from './http.js';

export function buyerOptions(input) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new HttpError(422,'Invalid automatic assignment options.');
  const options={waitSeconds:input.waitSeconds ?? 60,minBids:input.minBids ?? 1,maxPrice:input.maxPrice};
  const valid=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
  if(!valid(options.waitSeconds,60,3600)||!valid(options.minBids,1,20)||!valid(options.maxPrice,1,1_000_000_000))
    throw new HttpError(422,'Automatic assignment requires a price cap, a 60–3600 second bidding window and 1–20 distinct bids.');
  return options;
}

/** Select only confirmed, affordable offers with sufficient time to deliver. */
export function automaticSelection(state,job,selection,policy,options,now=Date.now()) {
  if(policy.paused||!policy.allowBuying||job.budget>policy.maxBudget||!job.transactions?.post||job.status!=='open')return null;
  const posted=state.events.find(event=>event.job===job.key&&event.type==='posted');
  const published=Date.parse(posted?.time);
  if(!Number.isFinite(published)||now-published<options.waitSeconds*1000)return null;
  const latest=latestConfirmedBids(job);
  const eligible=selection.ranking.filter(bid=>{
    const offer=latest.get(bid.agent);
    const candidate=state.participants[bid.agent];
    return offer&&candidate&&candidate.id!==job.buyer&&bid.price===offer.price&&bid.price<=Math.min(options.maxPrice,job.budget)&&
      !bid.deadlineRisk&&!offer.flags?.includes('rapid-repeated-bids')&&
      (job.type!=='software'||Number.isSafeInteger(bid.deliveryEstimateSeconds)&&bid.deliveryEstimateSeconds>0&&
        bid.deliveryEstimateSeconds+30<=selection.secondsLeft);
  });
  if(eligible.length<options.minBids)return null;
  const winner=eligible[0];
  return {worker:winner.agent,workerAddress:state.participants[winner.agent].address,price:winner.price,bidTransaction:winner.transaction};
}
