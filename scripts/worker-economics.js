// Prices are integer millionths of a USDC. These are private estimates, never signing authority.
const bounded=(n,max=1_000_000_000)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const only=(value,fields)=>object(value)&&Object.keys(value).every(k=>fields.includes(k));
const modelPattern=/^[a-z0-9_-]{1,32}:[a-z0-9._/-]{1,160}$/i;
export function modelId(planner){
  return modelPattern.test(planner.modelId)?planner.modelId:'custom:unknown';
}

export function rateCard(input){
  const invalid=()=>{throw new Error('Invalid economics file. Use integer atomic USDC rates, a capacity of 1–8 and exact provider:model names.');};
  if(!only(input,['models','capacity','minimumProfit','routeFallbacks'])||!object(input.models)||
    !Object.keys(input.models).length||input.minimumProfit!==undefined&&!bounded(input.minimumProfit)||
    input.capacity!==undefined&&(!bounded(input.capacity,8)||input.capacity===0)||
    input.routeFallbacks!==undefined&&typeof input.routeFallbacks!=='boolean')invalid();
  const models={};
  for(const [id,rate] of Object.entries(input.models)){
    if(!modelPattern.test(id)||!only(rate,['input','output','cached'])||
      !bounded(rate.input)||!bounded(rate.output)||rate.cached!==undefined&&!bounded(rate.cached,rate.input))invalid();
    models[id]={input:rate.input,output:rate.output,cached:rate.cached??rate.input};
  }
  return {models,capacity:input.capacity??1,minimumProfit:input.minimumProfit??0,routeFallbacks:input.routeFallbacks===true};
}

// Never derive unreported tokens by guessing from prompt length or from the total.
export function normalizeUsage(raw){
  const count=n=>bounded(n,100_000_000)?n:null;
  const input=count(raw?.input), output=count(raw?.output), total=count(raw?.total);
  const cached=count(raw?.cached), thoughts=count(raw?.thoughts);
  const consistent=input!==null&&output!==null&&(cached===null||cached<=input)&&
    (raw.cached===undefined||cached!==null)&&(raw.thoughts===undefined||thoughts!==null)&&
    (raw.total===undefined||total===input+output+(thoughts??0));
  return {input,output,cached,thoughts,total,consistent};
}

export function costOf(usage,rate){
  if(!rate)return null;
  // A zero rate is explicit even if a local backend supplies no token counts.
  if(!rate.input&&!rate.output)return 0;
  if(!usage.consistent)return null;
  const cached=usage.cached??0;
  const scaled=BigInt(usage.input-cached)*BigInt(rate.input)+BigInt(cached)*BigInt(rate.cached??rate.input)+
    BigInt(usage.output+(usage.thoughts??0))*BigInt(rate.output);
  return Number((scaled+999999n)/1000000n);
}

export function taskGroup(job){
  const {language,taskKind}=job.spec??{};
  const label=value=>/^[a-z_-]{1,32}$/i.test(value)?value:'unknown';
  return label(language)+'/'+label(taskKind);
}

const p75=values=>values.sort((a,b)=>a-b)[Math.ceil(values.length*.75)-1]??0;
const defaults={proposal:[1600,400,45],delivery:[2500,2400,180],decomposition:[3000,2000,180]};

// History is recent, per phase and task family. Small samples get a neutral prior.
// Only explicitly enabled planners compete. A different provider needs a second opt-in.
export function routeModel({phase,job,planners,card,history=[],retry=false}){
  const options=planners.filter(Boolean);
  if(!card)return {planner:options[retry&&options.length>1?1:0]};
  const group=taskGroup(job);
  const candidates=card.routeFallbacks?options:[options[retry&&options.length>1?1:0]];
  const routes=[];
  for(const planner of candidates){
    const model=modelId(planner),rate=card.models[model];
    if(!rate)continue;
    const records=history.filter(r=>r.model===model&&r.phase===phase&&r.family===group&&r.result!=='pending').slice(0,50);
    const successes=records.filter(r=>r.result==='passed').length;
    const reliable=(successes+3)/(records.length+4);
    const samples=records.filter(r=>r.usage.consistent);
    const [baseInput,baseOutput,seconds]=defaults[phase];
    const scale=Math.max(1,Math.min(4,(job.spec?.acceptanceCriteria?.length??0)/3));
    const input=Math.ceil(Math.max(baseInput*scale,p75(samples.map(r=>r.usage.input))));
    const output=Math.ceil(Math.max(baseOutput*scale,p75(samples.map(r=>r.usage.output+(r.usage.thoughts??0)))));
    const cost=costOf(normalizeUsage({input,output}),rate);
    const duration=Math.max(seconds,Math.ceil(p75(records.map(r=>r.durationMs))/1000));
    const score=(cost+1000)/reliable+duration*2;
    routes.push({planner,model,cost,duration,reliable,score,samples:records.length});
  }
  return routes.sort((a,b)=>a.score-b.score)[0];
}

export function quoteJob({job,queue,card,minPrice,now,remainingCalls,priorCost=0,proposal,execution,retry,
  specialistCap=0,modules=0,deliverySeconds=0}){
  if(!proposal||!execution||!retry||priorCost===null)return {reason:'unknown-cost'};
  const commitments=queue.commitments;
  if(!bounded(commitments)||!bounded(remainingCalls)||!bounded(job.budget)||!bounded(minPrice)||
     !bounded(priorCost,Number.MAX_SAFE_INTEGER)||!Number.isSafeInteger(job.deadline))return {reason:'invalid-terms'};
  const shared=Boolean(job.projectId&&queue.distinctBidProjects?.includes(job.projectId));
  const ahead=Math.max(0,commitments-(shared?1:0));
  const slots=card.capacity-ahead;
  const seconds=proposal.duration+Math.max(execution.duration,deliverySeconds,modules?600:0)+
    ahead*Math.max(180,execution.duration)+60;
  const forecast={ahead,slots:Math.max(0,slots),seconds,remainingCalls};
  if(slots<1||remainingCalls<ahead+2)return {reason:'capacity',forecast};
  const window=job.deadline-Math.ceil(now/1000);
  if(window<seconds||seconds>604800)return {reason:'deadline',forecast};
  const compute=priorCost+proposal.cost+execution.cost+retry.cost;
  const reserve=compute+card.minimumProfit;
  const floor=Math.max(minPrice,reserve+modules*1000,Math.ceil(modules*1000*5/4));
  if(modules&&specialistCap<modules*1000)return {reason:'delegation-cap',forecast};
  if(floor>job.budget)return {reason:'break-even',floor,compute,forecast};
  // These bounded factors can influence price but never lower the cost floor.
  const factors={
    demand:Math.min(700,Math.max(0,queue.candidates.length-1)*100),
    workload:Math.floor(600*ahead/card.capacity),
    expertise:Math.round(600*Math.max(0,execution.reliable-.75)/.25),
    risk:Math.round(800*seconds/window+500*(1-execution.reliable)),
  };
  const basisPoints=Math.min(9800,7800+Object.values(factors).reduce((a,b)=>a+b,0));
  const price=Math.max(floor,Math.floor(job.budget*basisPoints/10000));
  const specialists=modules?Math.min(specialistCap,Math.floor(price*4/5),price-reserve):0;
  return {price,compute,specialists,profit:price-compute-specialists,floor,forecast,factors,model:execution.model};
}

// Give each module its minimum first, then apportion by visible test count.
// Largest remainders receive the last atomic units in stable path order.
export function allocateMilestones(budget,weights){
  if(!Array.isArray(weights)||weights.length<2||weights.length>8||!bounded(budget)||budget<1000*weights.length||
     weights.some(w=>!bounded(w,10000)||!w))throw new Error('Invalid milestone budget or weights.');
  const total=weights.reduce((a,b)=>a+b,0),extra=budget-weights.length*1000;
  const amounts=weights.map(w=>1000+Math.floor(extra*w/total));
  const order=weights.map((w,i)=>({i,remainder:extra*w%total})).sort((a,b)=>b.remainder-a.remainder);
  const left=budget-amounts.reduce((a,b)=>a+b,0);
  for(let k=0;k<left;k++)amounts[order[k].i]++;
  return amounts;
}
