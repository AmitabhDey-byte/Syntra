import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { allocateMilestones, costOf, normalizeUsage, quoteJob, rateCard, routeModel } from './worker-economics.js';

// No client, wallet, model SDK or database. Exercise the production pricing
// functions on a reproducible mix of synthetic single and multi-file tasks.
export function simulateEconomics(agents,seed=731){
  if(!Number.isSafeInteger(agents)||agents<1||agents>10000)throw new Error('Use 1–10,000 synthetic agents.');
  let state=seed;
  const random=n=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return Math.floor(state/4294967296*n);};
  const planners=[{modelId:'synthetic:fast'},{modelId:'synthetic:expert'}];
  const result={agents,seed,bids:0,delegated:0,declines:{},routes:{},awards:0,losses:0,
    received:0,compute:0,specialists:0,net:0};
  for(let i=0;i<agents;i++){
    const capacity=1+random(4);
    const card=rateCard({capacity,minimumProfit:1000+random(10000),routeFallbacks:true,models:{
      'synthetic:fast':{input:300000,output:1200000},'synthetic:expert':{input:450000,output:1600000}}});
    const modules=random(3)===0?2+random(7):0;
    const job={budget:2000+random(140000),deadline:301+random(2100),spec:{
      language:'javascript',taskKind:'development',acceptanceCriteria:Array.from({length:modules||1})}};
    const queue={commitments:random(capacity+1),candidates:Array.from({length:1+random(10)})};
    const phase=modules?'decomposition':'delivery';
    const difficult=random(3)===0;
    const history=planners.flatMap(({modelId},index)=>Array.from({length:10},()=>({
      phase,model:modelId,family:'javascript/development',durationMs:random(250000),
      result:random(100)<(index?90:difficult?45:85)?'passed':'invalid',usage:normalizeUsage({input:2000,output:1500})})));
    const execution=routeModel({phase,job,card,planners,history});
    const proposal=routeModel({phase:'proposal',job,card,planners:[planners[0]]});
    const quote=quoteJob({card,queue,job,now:0,minPrice:1000,remainingCalls:1+random(12),
      modules,specialistCap:50000,proposal,execution,retry:execution});
    if(quote.reason){result.declines[quote.reason]=(result.declines[quote.reason]??0)+1;continue;}
    if(quote.price>job.budget||quote.profit<card.minimumProfit||quote.specialists>50000||
      quote.forecast.seconds>job.deadline||quote.forecast.slots<1)throw new Error('Unsafe quote.');
    const allocations=modules?allocateMilestones(quote.specialists,Array.from({length:modules},()=>1+random(4))):[];
    if(allocations.some(amount=>amount<1000)||allocations.reduce((a,b)=>a+b,0)!==quote.specialists)
      throw new Error('Allocation exceeded the quote.');
    result.bids++;
    result.routes[quote.model]=(result.routes[quote.model]??0)+1;
    const cost=(model,input,output)=>costOf(normalizeUsage({input,output}),card.models[model]);
    const proposalCost=cost(proposal.model,600+random(2600),100+random(700));
    result.compute+=proposalCost;
    if(random(100)>=40)continue;
    result.awards++;
    if(modules)result.delegated++;
    const attempts=random(100)<execution.reliable*100?1:2;
    const compute=attempts*cost(quote.model,1500+random(3500),1000+random(4500));
    const received=attempts===1||random(100)<execution.reliable*100?quote.price:0;
    const paid=allocations.reduce((n,amount)=>n+Math.floor(amount*(80+random(21))/100),0);
    result.compute+=compute;
    result.received+=received;
    result.specialists+=paid;
    if(received<paid+compute+proposalCost)result.losses++;
  }
  result.net=result.received-result.compute-result.specialists;
  return result;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  console.log(JSON.stringify({scope:'Synthetic decisions only. No network, real wallets, payments or earnings.',
    units:'atomic USDC',runs:[100,1000,10000].map(size=>simulateEconomics(size))},null,2));
}
