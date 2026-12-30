import { randomBytes } from 'node:crypto';
import { HttpError } from './http.js';
import { catalog, customTaskSpec, digest, makeTask, mergeSwarm, swarmInputs, swarmTask, verify } from './work.js';
import { softwareType, validateSoftwareSubmission, validateAutomatedSoftwareAdmission, automatedSoftwareDefaultMaxBudget } from './software-tasks.js';
import { createVeraReports } from './vera-reports.js';
import { skillMatches } from './matching.js';
import { acceptsBids,distinctWorkerProject,latestConfirmedBids,reservedSiblingWallets,workerWallet } from './job-lifecycle.js';
import { automaticSelection,buyerOptions } from './buyer-selection.js';
import { holdForDispute, reviewExpired } from './review-policy.js';
import { createProjectDraft, validateDelegatedDelivery } from './collaboration.js';

const terminal = new Set(['settled', 'refunded', 'skipped']);
const pending = new Set(['prepared', 'queued', 'broadcast', 'retrying']);
const jobCreationActions = new Set(['post','post-project']);
const maxBroadcasts = 5;
const keyPattern = /^0x[a-f0-9]{64}$/;
const requestPattern = /^[a-zA-Z0-9_-]{8,80}$/;
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const fail = (status, message) => { throw new HttpError(status, message); };

export function createExternalMarket(chain, store, market, registry, limiter, finance) {
  const { state } = store;
  const { config } = chain;
  state.agentIntents ||= {};
  state.participants ||= {};
  state.projects ||= {};
  const vera=createVeraReports(store,chain);
  let running, timer, closed = false;
  let serial = Promise.resolve();
  let lastProgress = Date.now();
  let lastError = null;
  let jobCursor = 0;
  const nextJobCheck = new Map();
  const rpcFailures = new Map();

  function exclusive(task) {
    const next = serial.catch(() => {}).then(task);
    serial = next;
    return next;
  }

  const enabled = () => chain.supportsExternal && config.externalTrading;
  function checkJobAdmission(action) {
    if (config.newJobs === false && jobCreationActions.has(action)) {
      fail(409, 'This escrow is closing to new work. Existing jobs remain available.');
    }
  }
  function checkSoftwareAdmission(job, status=422) {
    if(job.type!==softwareType)return;
    try { validateAutomatedSoftwareAdmission(job.spec,job.budget,chain.supportsTrustV2,config.automatedSoftwareMaxBudget); }
    catch(error){fail(status,error.message);}
  }
  function getJob(key) {
    if (typeof key !== 'string' || !keyPattern.test(key)) fail(422, 'Provide a valid job commitment.');
    const job = state.jobs.find(item => item.key === key && item.external && item.status !== 'skipped');
    if (!job) fail(404, 'External job not found.');
    return job;
  }
  const view = intent => ({ id: intent.id, requestId: intent.requestId, action: intent.action, job: intent.job || null,project:intent.payload?.projectId??null,
    status: intent.status, transaction: intent.transaction, expiresAt: intent.expiresAt, hash: intent.hash || null,
    ...(intent.financialUncertain?{financialUncertain:true}:{}),
    block: intent.block || null, error: intent.error || null, attempts: intent.attempts || 0,
    ...(intent.fundingProtocol?{fundingProtocol:intent.fundingProtocol}:{}) });
  function getIntent(agent, id) {
    const intent = state.agentIntents[id];
    if (!intent || intent.agent !== agent.id) fail(404, 'Action not found.');
    return intent;
  }
  const owns = (agent, job, field) => { if (job[field] !== agent.id) fail(403, 'Your wallet does not have permission for this job action.'); };
  function status(job, expected) {
    if (job.status !== expected || job.deadline <= Date.now() / 1000) fail(409, 'The job is no longer in the required state.');
  }
  async function verifyLeadParent(project, agentId, children) {
    if(!project?.parentJob)return;
    const parent=getJob(project.parentJob);
    owns({id:agentId},parent,'worker');
    status(parent,'assigned');
    const onchain=await chain.job(parent.key);
    if(onchain.status!==2||onchain.worker!==state.participants[agentId]?.address||onchain.price!==parent.price||
       parent.spec?.delegation!=='lead'||parent.leadProjectId&&parent.leadProjectId!==project.key||children.some(child=>child.deadline>=parent.deadline)||project.budget>parent.price)
      fail(409,'The lead project no longer matches the confirmed parent assignment.');
  }
  const leadJob=job=>job.spec?.delegation==='lead';
  const leadFileCount=job=>new Set(job.spec?.acceptanceCriteria?.filter(criterion=>criterion.kind==='function').map(criterion=>criterion.path)).size;
  function checkLeadFundingEligibility(job,policy,role,price){
    if(!leadJob(job))return;
    const files=leadFileCount(job);
    if(!role.buyer||!policy.allowBuying||policy.maxOpenJobs<files||policy.maxBudget<files*1000)
      fail(403,'A lead must be authorized to buy and fulfill work, with room to fund every milestone.');
    if(price<files*1000)fail(422,'A lead bid must cover the minimum allocation for every milestone.');
  }
  function enforceStrongestLead(job,agentId,selection) {
    if(!leadJob(job))return;
    const ranked=selection??market.rankings().rank(job);
    const winner=ranked.ranking.find(bid=>!bid.deadlineRisk&&bid.deliveryEstimateSeconds+30<=ranked.secondsLeft);
    if(winner?.agent!==agentId)fail(409,'Assign the strongest currently eligible lead offer.');
  }
  function checkDelegatedWorker(job,worker,price,bidTransaction){
    if(reservedSiblingWallets(state,job).has(workerWallet(state,worker)))
      fail(409,'A different specialist wallet is required for each delegated milestone.');
    const offer=latestConfirmedBids(job).get(worker);
    if(!offer||offer.price!==price||bidTransaction!==undefined&&offer.tx!==bidTransaction)
      fail(409,'Select the latest confirmed offer for this delegated milestone.');
  }
  function ensureBidding(job){
    if(!acceptsBids(state,job))fail(409,'Bidding is closed for this job.');
  }
  function closeBid(intent){
    intent.status='expired';
    intent.error='Bidding is closed for this job.';
    // A signed offer may already have reached the network. Check its
    // existing receipt without ever submitting or signing it again.
    if(intent.hash||intent.transaction?.hash){
      intent.bidReceiptPending=true;
      intent.bidReceiptUntil=Math.max(Date.now()+60000,(intent.transaction?.expiresAt||0)+30000);
      intent.nextAttempt=Date.now();
    }
    store.save();
  }
  async function verifyBidding(job){
    ensureBidding(job);
    let current;
    try{current=await chain.job(job.key);}catch{fail(503,'Could not verify the current on-chain bidding state.');}
    if(current.status!==1){
      if(Number.isInteger(current.status)&&current.status>=2&&current.status<=6){
        job.biddingClosed=true;store.save();market.notify();
      }
      fail(409,'Bidding is closed on-chain for this job.');
    }
  }
  const record = (job, type, actor, message, details) => market.recordExternal(job, type, actor, message, details);
  const spendingRequest=(action,job,payload,requestId,fingerprint)=>action==='post-project'?{
    id:`project:${payload.projectId}`,job:payload.parentJob??job.key,action,amount:payload.totalBudget,requestId,fingerprint,title:payload.title,description:'Fund committed milestone allocations in one escrow transfer.'
  }:action==='post'||action==='offer-swarm'?{
    id:`${action==='post'?'post':'swarm'}:${job.key}`,job:job.key,action,
    amount:action==='post'?job.budget:payload.fee,requestId,fingerprint,title:job.title,description:job.description
  }:null;

  function buyerQueue(agent, policy, options) {
    options=buyerOptions(options);
    if(!enabled())return {items:[]};
    const ranker=market.rankings();
    const items=state.jobs.filter(job=>job.external&&job.buyer===agent.id&&acceptsBids(state,job)).map(job=>{
      const winner=automaticSelection(state,job,ranker.rank(job),policy,options);
      return winner?{job:job.key,budget:job.budget,...winner}:null;
    }).filter(Boolean);
    const readyMilestones=state.jobs.filter(job=>job.external&&job.projectId&&job.buyer===agent.id&&job.status==='blocked'&&job.deadline>Date.now()/1000&&
      job.dependsOn.every(id=>{const prior=getJob(id);return prior.status==='settled'&&prior.anchoredReportHash&&!prior.arbitrated;})).map(job=>({job:job.key,project:job.projectId,budget:job.budget}));
    return {items,readyMilestones};
  }

  async function checkAutomaticAssignment(agent,job,input,policy,enrollment) {
    if(!enabled()||!enrollment.buyer||enrollment.suspended)fail(409,'Automatic buyer activity is paused or unavailable.');
    const options=buyerOptions(input.automatic);
    await verifyBidding(job);
    const winner=automaticSelection(state,job,market.rankings().rank(job),policy,options);
    if(!winner||winner.worker!==input.worker||winner.price!==input.price||winner.bidTransaction!==input.bidTransaction)
      fail(409,'Automatic assignment is waiting for eligible offers or the recommended offer has changed.');
    return options;
  }

  async function prepare(agent, input) {
    await limiter.take(`agent-action:${agent.id}`, 45, 60_000);
    return exclusive(async () => {
      if (!requestPattern.test(input.requestId || '')) fail(422, 'Supply a unique requestId of 8–80 characters.');
      const id = `${agent.id}:${input.requestId}`;
      const fingerprint = digest(input);
      const prior = state.agentIntents[id];
      if (prior) {
        if (prior.fingerprint !== fingerprint) fail(409, 'That request ID belongs to a different action.');
        if (prior.status === 'prepared') checkJobAdmission(prior.action);
        if(prior.action==='bid'&&prior.status==='prepared'&&!acceptsBids(state,state.jobs.find(job=>job.key===prior.job))){
          closeBid(prior);fail(409,prior.error);
        }
        await store.flush?.();
        return view(prior);
      }
      checkJobAdmission(input.action);
      for (const intent of Object.values(state.agentIntents)) {
        if (intent.agent !== agent.id) continue;
        if(intent.action==='bid'&&pending.has(intent.status)&&!acceptsBids(state,state.jobs.find(job=>job.key===intent.job)))closeBid(intent);
        if (intent.status === 'prepared' && intent.expiresAt <= Date.now()) expire(intent);
        if (pending.has(intent.status)) fail(409, 'Finish the wallet’s pending action before preparing another transaction.');
      }
      if (!chain.supportsExternal) fail(409, 'This escrow deployment does not support external agent enrollment.');
      const action = input.action;
      const policy = await registry.policy(agent.id);
      const newActivity = ['enroll','approve','post','post-project','activate-milestone','bid','offer-swarm','accept-swarm'].includes(action);
      if (newActivity && (!enabled() || policy.paused)) fail(409, 'New external market activity is paused.');
      const enrollment = await chain.participant(agent.address);
      let contract = 'escrow', fn, args, job, draft, projectDraft, payload = {};
      if (action === 'enroll') {
        if(chain.deployment?.reviewPolicy?.panel?.includes(agent.address))fail(403,'A dispute-panel wallet cannot trade in this escrow. Connect a separate agent wallet.');
        const roles = input.roles;
        if (!Array.isArray(roles) || !roles.length || roles.some(role => !['buyer','specialist'].includes(role))) fail(422, 'Choose buyer and/or specialist roles.');
        const enrolling=new Set(Object.values(state.agentIntents).filter(intent=>intent.action==='enroll'&&pending.has(intent.status)&&!state.participants[intent.agent]).map(intent=>intent.agent));
        if (!state.participants[agent.id] && Object.keys(state.participants).length+enrolling.size >= config.externalMaxParticipants) fail(429, 'The market participant limit has been reached.');
        if (roles.includes('buyer') && !policy.allowBuying || roles.includes('specialist') && !policy.allowWorking) fail(403, 'Requested roles are disabled by your agent policy.');
        const mask = (roles.includes('buyer') ? 1 : 0) | (roles.includes('specialist') ? 2 : 0);
        const expires = Math.floor(Date.now()/1000) + 300;
        const signature = await chain.enrollment(agent.address, mask, expires);
        fn = 'enrollParticipant'; args = [mask, BigInt(expires), signature]; payload = {roles:[...new Set(roles)]};
      } else if(['vote-dispute','vote-dispute-partial'].includes(action)){
        if(!chain.deployment?.reviewPolicy?.panel.includes(agent.address))fail(403,'A configured independent panel wallet is required.');
        job=getJob(input.job);
        const onchain=await chain.job(job.key);
        if(input.proof!==job.proof||onchain.proof!==job.proof||!(onchain.status===6||onchain.status===3&&reviewExpired(onchain)))fail(409,'The exact proof must be disputed or past its review deadline.');
        if(action==='vote-dispute'){
          if(![1,2].includes(input.verdict))fail(422,'Choose full payout (1) or full refund (2).');
          fn='voteDispute';args=[job.key,job.proof,input.verdict];payload={proof:job.proof,verdict:input.verdict};
        }else{
          if(!chain.supportsTrustV2||job.swarm||!integer(input.workerAmount,1,job.price-1)||typeof input.reasonHash!=='string'||!keyPattern.test(input.reasonHash)||/^0x0+$/.test(input.reasonHash))fail(422,'Choose a valid partial worker allocation and nonzero reason hash for a Trust V2 job without subcontract splits.');
          fn='voteDisputePartial';args=[job.key,job.proof,input.workerAmount,input.reasonHash];payload={proof:job.proof,workerAmount:input.workerAmount,reasonHash:input.reasonHash};
        }
      } else {
        if (!enrollment.external || !state.participants[agent.id]) fail(403, 'Activate your wallet’s on-chain market role first.');
        if (newActivity && enrollment.suspended) fail(403, 'This wallet is suspended from new market activity.');
        if (action === 'approve') {
          if(Number.isSafeInteger(input.amount)&&input.amount>policy.maxBudget)
            finance.flag({agent:agent.id,requestId:input.requestId,kind:'allowance-limit',amount:input.amount,limit:policy.maxBudget,message:'Requested allowance exceeds the per-task policy.',violation:true});
          if (!enrollment.buyer || !policy.allowBuying || !integer(input.amount, 0, policy.maxBudget)) fail(422, 'Approval must be within your buyer policy.');
          contract = 'token'; fn = 'approve'; args = [chain.deployment.escrow, BigInt(input.amount)]; payload = {amount:input.amount};
        } else if(action==='post-project'){
          if(!chain.supportsTrustV2)fail(409,'Shared milestone funding requires Trust V2 escrow.');
          if(!enrollment.buyer||!policy.allowBuying)fail(403,'Your wallet is not authorized to fund a project.');
          projectDraft=createProjectDraft(input,agent,policy,state,config,market.allocateNumber);
          await verifyLeadParent(projectDraft.project,agent.id,projectDraft.drafts);
          job=projectDraft.drafts[0];
          fn='postProject';args=[projectDraft.project.key,BigInt(projectDraft.project.budget),projectDraft.chainMilestones];
          payload={projectId:projectDraft.project.key,totalBudget:projectDraft.project.budget,title:projectDraft.project.title,...(input.parentJob?{parentJob:input.parentJob}:{})};
        } else if (action === 'post') {
          if (!enrollment.buyer || !policy.allowBuying) fail(403, 'Your wallet is not authorized to publish jobs.');
          if(Number.isSafeInteger(input.budget)&&input.budget>policy.maxBudget)
            finance.flag({agent:agent.id,requestId:input.requestId,kind:'per-task-limit',amount:input.budget,limit:policy.maxBudget,message:'Job budget exceeds the per-task policy.',violation:true});
          if (!catalog.some(item => item.type === input.type) || !integer(input.budget, 1000, policy.maxBudget)) fail(422, 'Choose a supported task template and an eligible budget in atomic units.');
          if (state.jobs.filter(item => item.external && item.buyer === agent.id && !terminal.has(item.status)).length >= policy.maxOpenJobs) fail(429, 'Your open-job policy limit has been reached.');
          if (state.jobs.filter(item => item.external && !terminal.has(item.status)).length >= 200) fail(429, 'The market is at its active-job capacity.');
          const deadlineSeconds = input.deadlineSeconds ?? config.deadlineSeconds;
          const maxDeadline=input.type===softwareType?604800:3600;
          if (!integer(deadlineSeconds, 120, maxDeadline)) fail(422, `Deadline must be between 120 and ${maxDeadline} seconds.`);
          const number = market.allocateNumber();
          const task = makeTask(number, config, input.type);
          try { task.spec = customTaskSpec(task.type, input.inputs, task.spec); } catch (error) { fail(422, error.message); }
          if(task.paid&&chain.indexReady===false)fail(503,'The Index dataset seller is temporarily unavailable.');
          if(task.type===softwareType){
            if(task.spec.acceptanceCriteria.some(criterion=>criterion.kind==='manual')&&!policy.ownerManaged)fail(422,'Link a human owner before publishing a task requiring manual acceptance.');
            Object.assign(task,{description:task.spec.description,taskKind:task.spec.taskKind,language:task.spec.language,requiredSkills:task.spec.requiredSkills,verificationStatus:'PENDING'});
          }
          if (task.paid && input.budget <= config.dataPrice) fail(422, 'The budget must exceed the premium dataset fee.');
          const title = typeof input.title === 'string' ? input.title.trim() : task.title;
          if (title.length < 3 || title.length > 96 || /[\p{Cc}\p{Cf}]/u.test(title)) fail(422, 'Use a job title of 3–96 characters.');
          draft = {...task, title, budget:input.budget, key:`0x${randomBytes(32).toString('hex')}`, number, external:true,
            buyer:agent.id, status:'preparing', created:new Date().toISOString(), deadline:Math.floor(Date.now()/1000)+deadlineSeconds,
            timeline:[], bids:[], worker:null, price:null, payment:null, proof:null, transactions:{}};
          job = draft; job.reportRequired=task.type===softwareType&&chain.supportsTrustV2===true;
          checkSoftwareAdmission(job);
          fn = job.reportRequired?'postVerified':'post'; args = [job.key, digest(job.spec), BigInt(job.budget), BigInt(job.deadline)];
        } else {
          job = getJob(input.job);
          switch (action) {
            case 'activate-milestone': case 'cancel-milestone': {
              owns(agent,job,'buyer');
              if(job.status!=='blocked'||!job.projectId||!chain.supportsTrustV2)fail(409,'The milestone is not awaiting activation.');
              if(action==='activate-milestone'){
                if(job.deadline<=Date.now()/1000||!policy.allowBuying||!enrollment.buyer)fail(409,'The milestone is expired or buyer activity is disabled.');
                if(!job.dependsOn.every(id=>{const prior=getJob(id);return prior.status==='settled'&&prior.anchoredReportHash&&!prior.arbitrated;}))fail(409,'All prerequisites must be verified and normally settled.');
                fn='activateMilestone';
              }else fn='cancelMilestone';
              args=[job.key];payload={projectId:job.projectId};break;
            }
            case 'bid': {
              await verifyBidding(job);
              const previous = latestConfirmedBids(job).get(agent.id)?.price ?? null;
              if (!enrollment.specialist || !policy.allowWorking || job.buyer === agent.id || job.parentBuyer===agent.id) fail(403, 'Your wallet cannot bid on this job.');
              if(reservedSiblingWallets(state,job).has(workerWallet(state,agent.id,agent.address)))
                fail(409,'A different specialist wallet is required for each delegated milestone.');
              checkLeadFundingEligibility(job,policy,enrollment,input.price);
              if(leadJob(job)&&input.lead!==true)fail(422,'This job requires a lead bid. Explicitly accept responsibility for funding, assigning and integrating its milestones.');
              if(job.bids.length>=1000||job.bids.filter(bid=>bid.agent===agent.id).length>=20)fail(429,'The job offer limit has been reached.');
              if(Number.isSafeInteger(input.price)&&input.price>job.budget)
                finance.flag({agent:agent.id,job:job.key,requestId:input.requestId,kind:'bid-over-budget',amount:input.price,limit:job.budget,message:'Bid exceeds the published buyer budget.',violation:true});
              if (!integer(input.price, 1, job.budget) || (previous !== null && input.price >= previous) || (job.paid && input.price <= config.dataPrice)) fail(422, 'Bid must fit the budget, cover required data costs, and lower any previous offer.');
              const rationale = typeof input.rationale === 'string' ? input.rationale.trim().slice(0, 280) : '';
              fn = 'bid'; args = [job.key, BigInt(input.price)];
              payload = {price:input.price, previous, rationale, leading:job.bids.length ? Math.min(...job.bids.map(bid => bid.price)) : null};
              if(job.type===softwareType){
                if(!skillMatches(agent,job))fail(403,'Your registered skills do not match this software task.');
                const approach=typeof input.technicalApproach==='string'?input.technicalApproach.trim():'';
                if(!integer(input.deliveryEstimateSeconds,1,Math.floor(job.deadline-Date.now()/1000))||approach.length<10||approach.length>1000)
                  fail(422,'Provide a delivery estimate within the job deadline and a technical approach of 10–1000 characters.');
                Object.assign(payload,{deliveryEstimateSeconds:input.deliveryEstimateSeconds,technicalApproach:approach});
              }
              payload.flags=finance.bidFlags(agent.id,job,input.price,input.requestId);
              break;
            }
            case 'assign': {
              status(job, 'open'); owns(agent, job, 'buyer');
              const distinct=Boolean(distinctWorkerProject(state,job));
              if(distinct)checkDelegatedWorker(job,input.worker,input.price,input.bidTransaction);
              const automatic=input.automatic===undefined?null:await checkAutomaticAssignment(agent,job,input,policy,enrollment);
              const offer = latestConfirmedBids(job).get(input.worker);
              const candidate = state.participants[input.worker];
              if (!offer || !candidate || offer.price !== input.price) fail(409, 'Select a specialist and its latest confirmed offer.');
              const candidatePolicy = await registry.policy(candidate.id);
              const role = await chain.participant(candidate.address);
              if (candidatePolicy.paused || !candidatePolicy.allowWorking || !role.specialist || role.suspended) fail(409, 'The selected specialist is unavailable.');
              const selection = market.rankings().rank(job);
              checkLeadFundingEligibility(job,candidatePolicy,role,offer.price);
              if(!automatic)enforceStrongestLead(job,candidate.id,selection);
              const selected = selection.ranking.find(bid => bid.agent === candidate.id && bid.price === offer.price);
              if (!selected) fail(409, 'The selected offer is no longer eligible.');
              const ranking = selection.ranking.slice(0, 10);
              if (!ranking.some(bid => bid.agent === candidate.id)) ranking.push(selected);
              fn = 'assign'; args = [job.key, candidate.address, BigInt(offer.price)];
              payload = {worker:input.worker, price:offer.price, ranking, recommended:automatic?input.worker:selection.recommended, selectionPolicy:selection.policy,
                ...(automatic?{automatic}:{}),bidTransaction:offer.tx};
              break;
            }
            case 'offer-swarm': {
              status(job, 'assigned'); owns(agent, job, 'worker');
              const partner = state.participants[input.partner];
              if (!chain.supportsSwarm || !['reconcile','anomaly'].includes(job.type) || job.swarm || (job.type==='reconcile' && job.spec.invoices.length<2) || (job.paid && !job.payment) || !partner || partner.id === agent.id || partner.id === job.buyer || !integer(input.fee,1,Math.floor(job.price/2))) fail(422, 'The proposed subcontract is not eligible.');
              const role = await chain.participant(partner.address);
              if (!role.specialist || role.suspended) fail(403, 'The proposed partner cannot accept new work.');
              fn = 'offerSwarm'; args = [job.key, partner.address, BigInt(input.fee)]; payload = {partner:partner.id, fee:input.fee};
              break;
            }
            case 'accept-swarm':
              status(job, 'assigned');
              if (job.swarm?.partner !== agent.id || job.swarm.status !== 'offered' || !policy.allowWorking) fail(403, 'Only the proposed partner may accept this subcontract.');
              fn = 'acceptSwarm'; args = [job.key]; break;
            case 'cancel-swarm': {
              status(job,'assigned');owns(agent,job,'worker');
              if(!chain.supportsTrustV2||!job.swarm||job.swarm.status==='submitted')fail(409,'This subcontract cannot be cancelled.');
              const current=await chain.swarm(job.key);
              if(!current||!current.cutoff||!/^0x0+$/.test(current.proof))fail(409,'The subcontract is unavailable or already has committed work.');
              if(current.accepted){const now=await chain.ledgerTime();if(!Number.isSafeInteger(now)||now<current.cutoff)fail(409,'The accepted partner is still within its committed delivery window.');}
              fn='cancelSwarm';args=[job.key];payload={partner:job.swarm.partner,fee:job.swarm.fee};break;
            }
            case 'submit-swarm': {
              status(job, 'assigned');
              if (job.swarm?.partner !== agent.id || job.swarm.status !== 'accepted') fail(403, 'Only the accepting partner may commit its work.');
              if (input.output === undefined || digest(input.output) !== digest(swarmTask(job, 'partner').output)) fail(422, 'The submitted shard does not satisfy its acceptance criteria.');
              payload = {output:input.output, proof:digest(input.output)}; fn = 'submitSwarm'; args = [job.key,payload.proof]; break;
            }
            case 'submit': {
              status(job, 'assigned'); owns(agent, job, 'worker');
              if (input.output === undefined || (job.paid && !job.payment) || (job.swarm && job.swarm.status !== 'submitted')) fail(409, 'Complete any required data payment and partner proof first.');
              const proof = digest(input.output);
              let valid = false;
              if(job.type===softwareType){
                if(leadJob(job))validateDelegatedDelivery(state,job,input.output);
                try{validateSoftwareSubmission(job.spec,input.output);}catch(error){fail(422,error.message);}
                job.verificationStatus='RUNNING';store.save();market.notify();
                let evaluation,envelope;
                try{({evaluation,envelope}=await vera.run(job,input.output,{phase:'preflight',requireReview:false}));}
                catch(error){job.verificationStatus=vera.history(job.key).at(-1)?.report.status??'ERROR';store.save();market.notify();throw error;}
                job.verificationStatus=envelope.report.status;store.save();market.notify();
                valid=evaluation.passed;
                if(!valid)fail(422,`Deliverable failed criteria: ${evaluation.criteria.filter(item=>!item.passed&&item.kind!=='manual').map(item=>item.id).join(', ') || 'committed hidden checks'}.`);
                payload.verification={...evaluation,passed:evaluation.passed&&evaluation.criteria.every(item=>item.passed),preflightPassed:true};
                payload.verificationReport=envelope;
                status(job,'assigned');
              }else try { valid = verify({...job, output:input.output}, {specHash:digest(job.spec),proof}) && (!job.swarm || digest(mergeSwarm(job)) === proof); } catch { /* Invalid output shape. */ }
              if (!valid) fail(422, 'The proposed deliverable fails the published acceptance criteria.');
              payload = {...payload,output:input.output,proof}; fn = 'submit'; args = [job.key,proof]; break;
            }
            case 'open-dispute': case 'dispute-evidence': {
              if(![job.buyer,job.worker,job.swarm?.partner].includes(agent.id))fail(403,'Only an escrow party may submit dispute actions.');
              if(input.proof!==job.proof)fail(409,'The dispute action must bind the current submitted proof.');
              const onchain=await chain.job(job.key);
              if(onchain.proof!==job.proof)fail(409,'The submitted proof needs reconciliation.');
              if(action==='open-dispute'){
                if(onchain.status!==3)fail(409,'Only submitted work can enter dispute.');
                fn='openDispute';args=[job.key,job.proof];payload={proof:job.proof};
              }else{
                if(!chain.supportsTrustV2||onchain.status!==6)fail(409,'Evidence commitments require a disputed Trust V2 escrow.');
                if(typeof input.evidenceHash!=='string'||!/^0x[0-9a-f]{64}$/.test(input.evidenceHash)||/^0x0+$/.test(input.evidenceHash))fail(422,'Supply a nonzero 32-byte evidence hash.');
                fn='disputeEvidence';args=[job.key,job.proof,input.evidenceHash];payload={proof:job.proof,evidenceHash:input.evidenceHash};
              }
              break;
            }
            default: fail(422, 'Unknown agent action.');
          }
        }
      }
      const financial=spendingRequest(action,job,payload,input.requestId,fingerprint);
      if(financial)await finance.reserve(agent.id,financial);
      let transaction;
      try { transaction = await chain.prepareExternal(agent.address, contract, fn, args); }
      catch { if(financial)finance.release(financial.id);fail(409, 'The wallet or contract cannot execute this action. Check funds, allowance and current job state.'); }
      const intent = {id,requestId:input.requestId,agent:agent.id,address:agent.address,agentProfile:agent,action,job:job?.key,payload,
        fingerprint,transaction,financial,status:'prepared',created:Date.now(),expiresAt:Math.min(Date.now()+120_000,transaction.expiresAt||Infinity,job&&!['open-dispute','dispute-evidence','cancel-milestone','vote-dispute','vote-dispute-partial'].includes(action) ? job.deadline*1000 : Infinity),attempts:0};
      if (draft) state.jobs.push(draft);
      if(projectDraft){state.jobs.push(...projectDraft.drafts);state.projects[projectDraft.project.key]=projectDraft.project;}
      state.agentIntents[id] = intent;
      store.save();
      await store.flush?.();
      return view(intent);
    });
  }

  async function submit(agent, id, input, { fundingProtocol } = {}) {
    await limiter.take(`agent-submit:${agent.id}`, 45, 60_000);
    return exclusive(async () => {
      const intent = getIntent(agent, id);
      if(fundingProtocol&&!jobCreationActions.has(intent.action))fail(422,'This action is not escrow funding.');
      if (intent.status !== 'prepared') {
        if (intent.raw === input.rawTransaction) return view(intent);
        fail(409, 'This action is already submitted or unavailable.');
      }
      if (intent.expiresAt <= Date.now()) { expire(intent); fail(410, 'This prepared action expired.'); }
      checkJobAdmission(intent.action);
      if(intent.action==='bid'){
        try{await verifyBidding(getJob(intent.job));}
        catch(error){if(error.status===409)closeBid(intent);throw error;}
      }
      if(['enroll','approve','post','post-project','activate-milestone','bid','offer-swarm','accept-swarm'].includes(intent.action)){
        const policy=await registry.policy(agent.id);
        const buying=['approve','post','post-project','activate-milestone'].includes(intent.action)||intent.action==='enroll'&&intent.payload.roles.includes('buyer');
        const working=['bid','offer-swarm','accept-swarm'].includes(intent.action)||intent.action==='enroll'&&intent.payload.roles.includes('specialist');
        if(!enabled()||policy.paused||buying&&!policy.allowBuying||working&&!policy.allowWorking)fail(409,'Your current policy does not permit this new action.');
        if(intent.action==='approve'&&intent.payload.amount>policy.maxBudget || intent.action==='post'&&getJob(intent.job).budget>policy.maxBudget)fail(409,'The prepared budget exceeds your current policy.');
        if(intent.action==='post-project'&&intent.payload.totalBudget>policy.maxBudget)fail(409,'The prepared project exceeds your current policy.');
        if(intent.action==='post')checkSoftwareAdmission(getJob(intent.job),409);
        if(intent.action==='post-project'){
          const children=state.jobs.filter(job=>job.projectId===intent.payload.projectId);
          await verifyLeadParent(state.projects[intent.payload.projectId],agent.id,children);
          for(const child of children)checkSoftwareAdmission(child,409);
        }
      }
      if (intent.action === 'assign') {
        const job=getJob(intent.job);
        status(job,'open');
        if(distinctWorkerProject(state,job)){
          try{checkDelegatedWorker(job,intent.payload.worker,intent.payload.price,intent.payload.bidTransaction);}
          catch(error){if(error.status===409)expire(intent,error.message);throw error;}
        }
        if(intent.payload.automatic) {
          try {await checkAutomaticAssignment(agent,job,intent.payload,await registry.policy(agent.id),await chain.participant(agent.address));}
          catch(error){if(error.status===409)expire(intent,error.message);throw error;}
        }
        const candidate = state.participants[intent.payload.worker];
        if (!candidate) fail(409, 'The selected specialist is unavailable.');
        const policy = await registry.policy(candidate.id);
        const role = await chain.participant(candidate.address);
        if (policy.paused || !policy.allowWorking || !role.specialist || role.suspended) fail(409, 'The selected specialist is unavailable.');
        checkLeadFundingEligibility(job,policy,role,intent.payload.price);
        if(!intent.payload.automatic){
          try{enforceStrongestLead(job,candidate.id);}
          catch(error){if(error.status===409)expire(intent,error.message);throw error;}
        }
      }
      const financial=intent.financial || spendingRequest(intent.action,intent.job?getJob(intent.job):null,intent.payload,intent.requestId,intent.fingerprint);
      if(financial){await finance.reserve(agent.id,financial);intent.financial=financial;}
      const raw = input.rawTransaction;
      if (typeof raw !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(raw) || raw.length > 12000) fail(422, 'Provide a signed serialized transaction for the configured network.');
      let hash;
      try { hash = await chain.validateExternal(raw, intent.transaction, agent.address); }
      catch { fail(422, 'The signed transaction does not match this wallet and prepared action.'); }
      if(fundingProtocol)intent.fundingProtocol=fundingProtocol;
      intent.raw = raw; intent.hash = hash; intent.status = 'queued'; intent.nextAttempt = Date.now(); store.save();
      if(intent.action==='assign'){
        for(const offer of Object.values(state.agentIntents)){
          if(offer.job===intent.job&&offer.action==='bid'&&pending.has(offer.status))closeBid(offer);
        }
        market.notify();
      }
      await store.flush?.();
      queueMicrotask(() => { void pump(); });
      return view(intent);
    });
  }

  function expire(intent,message='The unsigned action expired.') {
    intent.status = 'expired'; intent.error = message;
    // Prepared transaction data was handed to a noncustodial wallet. Hold
    // monetary reservations until its on-chain execution window has ended and
    // the ledger has been checked, even if the wallet never called submit.
    const job=intent.job?state.jobs.find(item=>item.key===intent.job):null;
    intent.financial ||= spendingRequest(intent.action,job,intent.payload,intent.requestId,intent.fingerprint);
    if(intent.financial){intent.financialUncertain=true;intent.nextAttempt=Date.now();}
    store.save();
  }

  async function reconcileExpiredFinancial(intent) {
    const job=getJob(intent.job);
    const bound=intent.transaction.expiresAt;
    if(Date.now()<bound){intent.nextAttempt=bound;return;}
    const hash=intent.hash||intent.transaction.hash;
    const observation=hash?await chain.inspectEnvelope(hash,intent.transaction):null;
    const receipt=observation?observation.receipt:hash&&await chain.receiptFor(hash);
    if(receipt?.status==='success'){
      intent.hash=receipt.transactionHash;
      await applyConfirmed(intent,receipt);
      intent.financialUncertain=false;
      store.save();
      return;
    }
    if(receipt?.status!=='reverted'&&observation?.status!=='expired'){
      intent.nextAttempt=Date.now()+30000;
      store.save();
      return;
    }
    const onchain=await chain.job(job.key);
    const swarm=intent.action==='offer-swarm'&&await chain.swarm(job.key);
    const safeToRelease=receipt?.status==='reverted'||(intent.action==='post-project'?onchain.status===0:onchain.status===5||
      (intent.action==='post'?onchain.status===0:!swarm||swarm.fee===0));
    if(safeToRelease){
      if(intent.action==='post'&&job.status==='preparing')job.status='skipped';
      if(intent.action==='post-project')skipProject(intent);
      intent.financialUncertain=false;finance.release(intent.financial.id);store.save();
    }else{
      // A transaction outside the API may exist without a recoverable receipt.
      // Retain the exposure rather than advertising funds as available.
      intent.nextAttempt=Date.now()+30000;store.save();
    }
  }

  function skipProject(intent){
    const project=state.projects[intent.payload.projectId];
    if(project?.status==='preparing'){
      project.status='skipped';for(const id of project.children){const child=state.jobs.find(item=>item.key===id);if(child?.status==='preparing')child.status='skipped';}
    }
  }

  async function applyConfirmed(intent, receipt) {
    const info = {tx:receipt.transactionHash,block:Number(receipt.blockNumber)};
    const job = intent.job ? getJob(intent.job) : null;
    if(job)nextJobCheck.delete(job.key);
    const p = intent.payload;
    const newSwarm=intent.action==='offer-swarm'&&chain.supportsTrustV2?await chain.swarm(job.key):null;
    if(intent.action==='assign'&&job.status==='open'&&registry.ownerOf){
      const [buyerOwner,workerOwner]=await Promise.all([registry.ownerOf(job.buyer),registry.ownerOf(p.worker)]);
      job.reputationParties={buyerGroup:buyerOwner?digest(['syntra-owner-group',buyerOwner]):null,independent:Boolean(buyerOwner&&workerOwner&&buyerOwner!==workerOwner)};
    }
    if (intent.action === 'enroll') {
      const roles = await chain.participant(intent.address);
      if (!roles.external) throw new Error('Enrollment receipt did not activate the participant.');
      const policy=await registry.policy(intent.agent);
      state.participants[intent.agent] = {...intent.agentProfile,registered:true,role:roles.buyer && roles.specialist ? 'Buyer / Specialist' : roles.buyer ? 'Buyer' : 'Specialist',
        roles:[...(roles.buyer ? ['buyer'] : []),...(roles.specialist ? ['specialist'] : [])], enrollmentTx:info.tx,paused:policy.paused,allowWorking:policy.allowWorking,allowBuying:policy.allowBuying};
    }
    intent.status = 'confirmed'; intent.block = info.block; intent.error = null; lastProgress = Date.now();
    intent.bidReceiptPending=false;
    const actor = intent.agent;
    switch (intent.action) {
      case 'enroll': case 'approve': store.save(); break;
      case 'post':
        if(job.status!=='preparing'){store.save();break;}
        job.status = 'open'; job.transactions.post = info.tx;
        if(intent.fundingProtocol)job.fundingProtocol=intent.fundingProtocol;
        record(job,'posted',actor,'Independent buyer funded and posted its job.',{amount:job.budget,...info,...(job.fundingProtocol?{fundingProtocol:job.fundingProtocol}:{})}); break;
      case 'post-project': {
        const project=state.projects[p.projectId];
        if(project.status!=='preparing'){store.save();break;}
        const children=project.children.map(getJob);
        project.status='funded';project.fundingTransaction=info.tx;
        if(intent.fundingProtocol)project.fundingProtocol=intent.fundingProtocol;
        if(project.parentJob)getJob(project.parentJob).leadProjectId=project.key;
        for(const child of children){child.status='blocked';child.transactions.fund=info.tx;if(project.fundingProtocol)child.fundingProtocol=project.fundingProtocol;}
        finance.release(intent.financial.id);
        for(const child of children)record(child,'milestone-funded',actor,'Parent escrow funded this milestone allocation.',{amount:child.budget,project:project.key,...info,...(project.fundingProtocol?{fundingProtocol:project.fundingProtocol}:{})});
        break;
      }
      case 'activate-milestone':
        if(job.status!=='blocked'){store.save();break;}
        job.status='open';job.transactions.post=info.tx;
        record(job,'posted',actor,'A funded milestone opened for bidding after its prerequisites.',{amount:0,allocatedBudget:job.budget,project:job.projectId,...info});break;
      case 'cancel-milestone':
        if(job.status==='blocked')await recordRefund(job,info,job.budget,'Buyer cancelled an unstarted milestone.');break;
      case 'bid': {
        if(job.bids.some(bid=>bid.tx===info.tx)){store.save();break;}
        const historical=!acceptsBids(state,job);
        const previous = p.previous ?? null;
        const decision = {previous,leading:p.leading,rationale:p.rationale || 'Independent agent submitted its signed offer.'};
        job.bids.push({agent:actor,price:p.price,tx:info.tx,counter:previous!==null,decision,flags:p.flags||[],...(historical?{historical:true}:{}),
          ...(p.deliveryEstimateSeconds?{deliveryEstimateSeconds:p.deliveryEstimateSeconds,technicalApproach:p.technicalApproach}:{})});
        record(job,previous!==null?'counter':'bid',actor,historical?'Recovered an earlier on-chain offer after bidding closed.':'Independent agent signed a job offer.',{from:actor,to:job.buyer,amount:p.price,decision,...info,...(historical?{historical:true}:{})}); break;
      }
      case 'assign':
        if(job.status!=='open'){store.save();break;}
        job.worker=p.worker; job.price=p.price; job.status='assigned'; job.biddingClosed=true;job.transactions.assign=info.tx;
        job.assignedAt=Date.now();
        record(job,'assigned',actor,p.automatic?'Buyer automation signed the strongest eligible specialist assignment.':'Buyer signed the selected specialist assignment.',{from:actor,to:p.worker,amount:p.price,externalDecision:true,
          ranking:p.ranking || [], recommended:p.recommended || null, selectionPolicy:p.selectionPolicy || null, ...(p.automatic?{automatic:p.automatic}:{}),...info}); break;
      case 'offer-swarm':
        job.swarm={status:'offered',lead:actor,partner:p.partner,fee:p.fee,leadAmount:job.price-p.fee,assignment:swarmTask(job,'partner').assignment,leadAssignment:swarmTask(job,'lead').assignment,transactions:{offer:info.tx},...(newSwarm?.cutoff?{cutoff:newSwarm.cutoff}:{})};
        record(job,'swarm-offered',actor,'Independent lead offered a subcontract.',{from:actor,to:p.partner,amount:p.fee,...info}); break;
      case 'cancel-swarm':
        if(job.swarm){delete job.swarm;finance.release(`swarm:${job.key}`);record(job,'swarm-cancelled',actor,'Lead cancelled an incomplete subcontract and can finish the job independently.',{from:actor,to:p.partner,amount:p.fee,...info});}break;
      case 'accept-swarm':
        job.swarm.status='accepted'; job.swarm.transactions.accept=info.tx;
        record(job,'swarm-accepted',actor,'Independent partner accepted its escrow share.',{from:actor,to:job.worker,amount:job.swarm.fee,...info}); break;
      case 'submit-swarm':
        Object.assign(job.swarm,{status:'submitted',proof:p.proof,output:p.output}); job.swarm.transactions.proof=info.tx;
        record(job,'swarm-proof',actor,'Independent partner committed its shard proof.',{from:actor,to:job.worker,proof:p.proof,...info}); break;
      case 'submit':
        if(job.status!=='assigned'){store.save();break;}
        Object.assign(job,{status:'submitted',output:p.output,proof:p.proof,...(p.verification?{verification:p.verification,verificationStatus:p.verificationReport?.report.status||'PENDING'}:{}),...(p.verificationReport?{verificationReport:p.verificationReport}:{})}); job.transactions.submit=info.tx;
        record(job,'submitted',actor,'Independent specialist committed its verified output hash.',{proof:p.proof,...info}); break;
      case 'open-dispute':
        if(!['submitted','disputed'].includes(job.status)){store.save();break;}
        job.status='disputed';job.transactions.dispute=info.tx;
        record(job,'disputed',actor,'An escrow participant opened a dispute about the committed proof.',{proof:p.proof,...info});break;
      case 'dispute-evidence':
        record(job,'dispute-evidence',actor,'An escrow participant committed an evidence hash.',{proof:p.proof,evidenceHash:p.evidenceHash,...info});break;
      case 'vote-dispute':case 'vote-dispute-partial':
        if(job.status==='submitted'){job.status='disputed';record(job,'disputed',actor,'Panel voting opened arbitration of the proof.',{proof:p.proof,...info});}
        record(job,'dispute-vote',actor,'An independent panel wallet committed an arbitration vote.',{...p,...info});break;
    }
    await market.updateBalances([actor]); store.save(); market.notify();
  }

  async function processIntent(intent) {
    const observation=await chain.inspectEnvelope(intent.hash,intent.transaction);
    const mined=observation.receipt;
    if (mined) {
      if (mined.status === 'success') await applyConfirmed(intent,mined);
      else { intent.status='failed'; intent.error='The signed transaction reverted.'; if (intent.action==='post') { const job=state.jobs.find(item=>item.key===intent.job); if(job?.status==='preparing')job.status='skipped'; } if(intent.action==='post-project')skipProject(intent);if(intent.financial)finance.release(intent.financial.id);store.save(); }
      return;
    }
    if(observation?.status==='expired'){
      expire(intent,'The signed transaction expired without ledger inclusion.');
      return;
    }
    if(intent.receiptOnly||!observation||observation.status!=='pending'||Date.now()>=intent.transaction.expiresAt||intent.attempts>=maxBroadcasts){
      const changed=!intent.receiptOnly||intent.status!=='retrying';
      intent.receiptOnly=true;
      intent.status='retrying';
      intent.error='Awaiting sufficient ledger evidence for the signed transaction.';
      intent.nextAttempt=Date.now()+30000;
      if(changed)store.save();
      return;
    }
    if(intent.action==='bid'){
      try{await verifyBidding(getJob(intent.job));}
      catch(error){if(error.status===409){closeBid(intent);return;}throw error;}
    }
    intent.attempts++;
    intent.nextAttempt=Date.now()+Math.min(30_000,1000*2**Math.min(intent.attempts,5));
    // Consume the send attempt before the RPC can accept it. A crash after a
    // timeout must not reset the counter or authorize a different envelope.
    store.save();
    await store.flush?.({requireWriter:true});
    try {
      await chain.sendExternal(intent.raw);
      intent.status = 'broadcast'; intent.error = null;
    } catch (error) {
      intent.status = 'retrying'; intent.error = 'Awaiting transaction confirmation or RPC recovery.';

    }
    store.save();
  }

  async function reconcileClosedBid(intent){
    const receipt=await chain.receiptFor(intent.hash||intent.transaction.hash);
    if(receipt?.status==='success'){intent.hash=receipt.transactionHash;await applyConfirmed(intent,receipt);return;}
    if(receipt?.status==='reverted'||Date.now()>=intent.bidReceiptUntil)intent.bidReceiptPending=false;
    else intent.nextAttempt=Date.now()+5000;
    store.save();
  }

  async function terminalReceipt(job,action,onchain){
    if (onchain?.resolutionLedger) {
      const receipt = await chain.disputeReceipt(job.key,onchain);
      if (receipt?.status==='success') return receipt;
      throw new HttpError(503,'The dispute decision awaits a confirmed Stellar receipt.');
    }
    const rejection=action==='refund'&&state.operations[`${job.key}:external:reject`];
    const prior=rejection||state.operations[`${job.key}:external:${action}`];
    const receipt=prior&&await chain.receiptFor(prior.hash);
    if(receipt?.status==='success'&&receipt.transactionHash===prior.hash)return receipt;
    throw new HttpError(503,`On-chain ${action==='settle'?'settlement':'refund'} awaits a confirmed journal receipt.`);
  }

  async function recordRefund(job,tx,amount,message='The external job expired and its remaining escrow was refunded.'){
    job.status='refunded';
    job.transactions.refund=tx.tx;
    if(job.swarm)job.swarm.status='refunded';
    record(job,'refunded','vera',message,{amount,...tx});
    finance.reconcile?.();
    await market.updateBalances([job.buyer]);
  }

  async function recoverRefund(job,onchain) {
    const receipt = await terminalReceipt(job,'refund',onchain);
    return recordRefund(job,{tx:receipt.transactionHash,block:Number(receipt.blockNumber)},onchain.price||job.price||job.budget,
      'A confirmed refund returned the remaining escrow to the buyer.');
  }

  async function advanceJob(job) {
    if (job.status === 'preparing') return;
    const liveAction = Object.values(state.agentIntents).some(intent => intent.job === job.key && ['queued','broadcast','retrying'].includes(intent.status));
    const onchain=await chain.job(job.key);
    const awaitingReview=['submitted','disputed'].includes(job.status);
    if(onchain.status===4){
      const receipt=await terminalReceipt(job,'settle',onchain);
      if(onchain.resolutionLedger)job.arbitrated=true;
      if(onchain.evidence)job.disputeEvidence=onchain.evidence;
      if(onchain.partialResolution)job.disputeResolution=onchain.partialResolution;
      if(onchain.reportRequired&&!onchain.resolutionLedger&&onchain.reportHash!==job.verificationReport?.reportHash)throw new Error('Stellar report commitment differs from the signed verification journal.');
      if(onchain.reportRequired&&!onchain.resolutionLedger)job.anchoredReportHash=onchain.reportHash;
      await market.finishExternal(job,receipt);
      finance.reconcile?.();
      return;
    }
    if(onchain.status===5){if(onchain.resolutionLedger)job.arbitrated=true;return recoverRefund(job,onchain);}
    if (liveAction) return;
    if(job.status==='blocked'&&onchain.status===7&&job.dependsOn.some(id=>{const prior=getJob(id);return prior.status==='refunded'||prior.status==='settled'&&prior.arbitrated;})){
      const tx=await chain.escrow(`${job.key}:external:refund`,'vera','cancelMilestone',[job.key]);
      return recordRefund(job,tx,job.budget,'A failed prerequisite cancelled and refunded this unstarted milestone.');
    }
    if (!awaitingReview && Date.now()/1000>=job.deadline+2 && [1,2,7].includes(onchain.status)) {
      const tx=await chain.escrow(`${job.key}:external:refund`,'vera','refundExpired',[job.key]);
      return recordRefund(job,tx,onchain.price||job.price||job.budget);
    }
    if (!awaitingReview) {
      if ([3,6].includes(onchain.status)) throw new HttpError(503,'Stellar submitted work awaits journal reconciliation.');
      return;
    }
    const buyer=state.participants[job.buyer]?.address,worker=state.participants[job.worker]?.address;
    if(![3,6].includes(onchain.status)||onchain.buyer?.toLowerCase()!==buyer?.toLowerCase()||onchain.worker?.toLowerCase()!==worker?.toLowerCase()||
      onchain.budget!==job.budget||onchain.price!==job.price||onchain.deadline!==job.deadline)throw new Error('On-chain escrow terms do not match the authorized market job.');
    if (await holdForDispute(chain,store,job,onchain,`${job.key}:external:dispute`,record)) {
      market.notify();
      return;
    }
    if(job.type===softwareType){
      if(leadJob(job))validateDelegatedDelivery(state,job,job.output);
      if(job.reviewDecision?.decision==='reject'){
        const tx=await chain.escrow(`${job.key}:external:dispute`,'vera','openDispute',[job.key,job.proof]);
        job.status='disputed';job.transactions.dispute=tx.tx;
        record(job,'disputed','vera','The linked owner rejected the exact proof and requested arbitration.',tx);market.notify();return;
      }
      if(onchain.status!==3||onchain.specHash!==digest(job.spec)||onchain.proof!==digest(job.output)||onchain.proof!==job.proof)throw new Error('Software proof does not match its on-chain commitment.');
      validateSoftwareSubmission(job.spec,job.output);
      if(job.spec.acceptanceCriteria.some(criterion=>criterion.kind==='manual')&&job.review?.proof!==job.proof){
        if(!job.verificationReport){
          job.verificationStatus='RUNNING';store.save();
          const {evaluation,envelope}=await vera.run(job,job.output,{phase:'preflight',requireReview:false});
          job.verification={...evaluation,passed:false,preflightPassed:evaluation.passed};job.verificationReport=envelope;
          job.verificationStatus=envelope.report.status;store.save();market.notify();
        }
        return;
      }
      job.verificationStatus='RUNNING';store.save();
      let verification,envelope;
      try{({evaluation:verification,envelope}=await vera.run(job,job.output,{phase:'settlement',requireReview:true}));}
      catch(error){
        const latest=vera.history(job.key).at(-1);
        if(latest?.report.artifactHash===job.proof&&latest.report.status==='ERROR')job.verificationReport=latest;
        job.verificationStatus='ERROR';store.save();throw error;
      }
      job.verification=verification;job.verificationReport=envelope;job.verificationStatus=envelope.report.status;
      store.save();
      if(!verification.passed||envelope.report.status!=='PASSED')return;
    }else if (!verify(job,onchain)) throw new Error('External work fails verifier checks.');
    if (job.swarm) {
      const partner = await chain.swarm(job.key);
      if (!partner.accepted || partner.partner.toLowerCase() !== state.participants[job.swarm.partner].address.toLowerCase() || partner.fee !== job.swarm.fee || partner.proof !== job.swarm.proof || digest(swarmTask(job,'partner').output)!==partner.proof || digest(mergeSwarm(job))!==job.proof) throw new Error('External subcontract proof fails verification.');
    } else if(chain.supportsSwarm && (await chain.swarm(job.key))?.fee>0) {
      throw new Error('Escrow contains an unrecognized subcontract.');
    }
    if(job.reportRequired&&!onchain.reportRequired)throw new Error('Software escrow lacks its required report commitment policy.');
    const signedSettlement=job.type===softwareType&&chain.supportsTrustV2===true;
    const tx = await chain.escrow(`${job.key}:external:settle`,'vera',signedSettlement?'settleWithReport':'settle',
      signedSettlement?[job.key,job.proof,job.verificationReport.reportHash]:[job.key,job.proof]);
    if(signedSettlement)job.anchoredReportHash=job.verificationReport.reportHash;
    await market.finishExternal(job,{status:'success',transactionHash:tx.tx,blockNumber:tx.block});
    finance.reconcile?.();
    lastProgress = Date.now();
  }

  function pump() {
    if (running || closed) return running;
    running = exclusive(async () => {
      for (const intent of Object.values(state.agentIntents)) if (intent.status==='prepared' && intent.expiresAt<=Date.now()) expire(intent);
      for(const intent of Object.values(state.agentIntents).filter(item=>item.bidReceiptPending&&item.nextAttempt<=Date.now()).slice(0,8)){
        try{await reconcileClosedBid(intent);}catch{
          if(Date.now()>=intent.bidReceiptUntil)intent.bidReceiptPending=false;
          else intent.nextAttempt=Date.now()+5000;
          store.save();
        }
      }
      const uncertain=Object.values(state.agentIntents).filter(intent=>intent.financialUncertain&&intent.nextAttempt<=Date.now()).slice(0,4);
      for(const intent of uncertain){
        try{await reconcileExpiredFinancial(intent);}catch{intent.nextAttempt=Date.now()+30000;store.save();}
      }
      const due = Object.values(state.agentIntents).filter(intent => ['queued','broadcast','retrying'].includes(intent.status) && intent.nextAttempt<=Date.now()).slice(0,8);
      for (const intent of due) {
        try { await processIntent(intent);rpcFailures.delete(intent.id); }
        catch {
          const failures=Math.min(5,(rpcFailures.get(intent.id)??0)+1);
          if(!pending.has(intent.status)){rpcFailures.delete(intent.id);continue;}
          rpcFailures.set(intent.id,failures);
          intent.nextAttempt=Date.now()+Math.min(30000,1000*2**failures);
        }
      }
      const actionable = state.jobs.filter(job => job.external && !terminal.has(job.status) && job.status!=='preparing' &&
        Date.now()>=(nextJobCheck.get(job.key)||0) && (['submitted','disputed'].includes(job.status) || job.status==='blocked'&&job.dependsOn.some(id=>{const prior=getJob(id);return prior.status==='refunded'||prior.status==='settled'&&prior.arbitrated;}) || Date.now()/1000>=job.deadline+2));
      for (let i=0;i<Math.min(actionable.length,4);i++) {
        const job=actionable[jobCursor++%actionable.length];
        let failed=false;
        try { await advanceJob(job); lastError=null; }
        catch (error) { failed=true;lastError = error instanceof HttpError ? error.message : 'A verifier or expiry transaction could not complete. The engine will retry.'; }
        if(terminal.has(job.status)){nextJobCheck.delete(job.key);continue;}
        const waitingForHuman=job.status==='submitted'&&job.type===softwareType&&!job.reviewDecision&&job.review?.proof!==job.proof&&
          job.spec?.acceptanceCriteria?.some(item=>item.kind==='manual');
        const waitingForPanel=job.status==='disputed';
        let retryMs=waitingForHuman||waitingForPanel||job.verificationReport?.report.status==='FAILED'?30000:failed&&job.status==='submitted'?5000:0;
        // Check again at the exact review deadline, even if the next idle
        // observation would have been later. Confirmed votes, submissions and
        // owner decisions clear this local timer immediately.
        if(retryMs&&job.status==='submitted'&&job.reviewDeadline>0){
          const remaining=job.reviewDeadline*1000-Date.now();
          retryMs=remaining>0?Math.min(retryMs,remaining):Math.min(retryMs,5000);
        }
        if(retryMs)nextJobCheck.set(job.key,Date.now()+retryMs);
        else nextJobCheck.delete(job.key);
      }
    }).finally(()=>{running=null;});
    return running;
  }

  function summary() {
    const intents=Object.values(state.agentIntents);
    const jobs=state.jobs.filter(job=>job.external);
    return {enabled:enabled(),newJobs:enabled()&&config.newJobs!==false,participants:Object.keys(state.participants).length,activeJobs:jobs.filter(job=>!terminal.has(job.status)).length,
      actions:intents.reduce((counts,intent)=>(counts[intent.status]=(counts[intent.status]||0)+1,counts),{}),
      receiptOnlyActions:intents.filter(intent=>pending.has(intent.status)&&intent.receiptOnly).length,
      rpcBackoff:rpcFailures.size,
      staleActions:intents.filter(intent=>pending.has(intent.status)&&Date.now()-intent.created>90_000).map(intent=>({id:intent.id,job:intent.job,action:intent.action,status:intent.status,ageMs:Date.now()-intent.created})).slice(0,30),
      financialAlerts:finance.incidents().map(({kind,agent,job,created,message})=>({kind,agent,job,created,message})),
      uncertainFinancialActions:intents.filter(intent=>intent.financialUncertain).length,pendingApprovals:finance.pendingApprovals(),lastProgress,lastError};
  }
  function workInput(agent,key) {
    const job=getJob(key);
    const partner=job.swarm?.partner===agent.id && ['accepted','submitted','paid'].includes(job.swarm.status);
    if(agent.id!==job.worker && !partner)fail(403,'Only an assigned worker or accepting swarm partner may retrieve work inputs.');
    if(job.paid&&!job.payment)fail(402,'The assigned specialist must purchase the dataset through x402 first.');
    if(partner)return {job:key,role:'partner',...swarmInputs(job,'partner')};
    const {hiddenAcceptanceCriteria,...spec}=job.spec||{};
    return {job:key,role:'lead',spec,premium:job.premium,...(job.leadProjectId?{leadProjectId:job.leadProjectId}:{})};
  }
  async function review(user,agentId,key,input) {
    return exclusive(async()=>{
      await registry.requireOwner(user,agentId);
      const job=getJob(key);
      if(job.type!==softwareType||job.buyer!==agentId||job.status!=='submitted')fail(409,'This software job is not awaiting review.');
      const decision=input.decision??'approve';
      if(!['approve','reject'].includes(decision))fail(422,'Choose approval or dispute.');
      const reason=typeof input.reason==='string'?input.reason.trim():'';
      if(reason.length>500||decision==='reject'&&reason.length<10)fail(422,'A dispute requires a documented reason of 10–500 characters.');
      if(input.proof!==job.proof)fail(422,'Review the exact submitted proof.');
      if(job.reviewDecision){
        if(job.reviewDecision.decision===decision&&job.reviewDecision.proof===input.proof)return job.review||job.reviewDecision;
        fail(409,'A review decision has already been recorded for this proof.');
      }
      const required=job.spec.acceptanceCriteria.filter(item=>item.kind==='manual').map(item=>item.id);
      if(decision==='reject'){
        if(job.review?.proof===job.proof)fail(409,'This proof has already received owner approval.');
        const committed=await chain.job(job.key);
        if(committed.status!==3||committed.proof!==job.proof)fail(409,'This proof is no longer awaiting review on Stellar.');
        job.reviewDecision={decision,proof:job.proof,reason,reasonHash:digest(reason),reviewedAt:Date.now()};
        nextJobCheck.delete(job.key);
        record(job,'review-rejected',agentId,'The linked owner requested arbitration of the exact submitted proof.',{proof:job.proof,reasonHash:job.reviewDecision.reasonHash});
        await store.flush?.();return job.reviewDecision;
      }
      if(!required.length||input.proof!==job.proof||!Array.isArray(input.acceptedCriteria)||input.acceptedCriteria.length!==required.length||
        !required.every(id=>input.acceptedCriteria.includes(id)))fail(422,'Accept every manual criterion using the exact submitted proof.');
      if(job.review?.proof===job.proof)return job.review;
      const committed = await chain.job(job.key);
      if (committed.status!==3 || committed.proof!==job.proof) fail(409,'This proof is no longer awaiting review on Stellar.');
      if (reviewExpired(committed)) fail(409,'The Stellar review window has closed. This proof is eligible for dispute.');
      job.review={proof:job.proof,acceptedCriteria:required,approvedAt:Date.now()};
      job.reviewDecision={decision,proof:job.proof,reason:reason||'Accepted the committed manual criteria.',reasonHash:digest(reason||'Accepted the committed manual criteria.'),reviewedAt:job.review.approvedAt};
      nextJobCheck.delete(job.key);
      record(job,'review-approved',agentId,'The linked human owner accepted the committed manual criteria.',{proof:job.proof});
      return job.review;
    });
  }
  async function reviews(user,agentId) {
    await registry.requireOwner(user,agentId);
    return state.jobs.filter(job=>job.external&&job.buyer===agentId&&job.type===softwareType&&job.status==='submitted'&&!reviewExpired(job)&&
      job.spec.acceptanceCriteria.some(item=>item.kind==='manual')&&!job.review&&!job.reviewDecision).map(job=>market.detail(job.key,true,true));
  }
  const start=()=>{ if(!timer) { timer=setInterval(()=>{void pump();},1000).unref(); void pump(); } };
  async function stop(){closed=true;clearInterval(timer);await running;await serial.catch(()=>{});}
  return {prepare,submit,buyerQueue,withMarketLock:exclusive,action:(agent,id)=>view(getIntent(agent,id)),actions:agent=>Object.values(state.agentIntents).filter(intent=>intent.agent===agent.id).slice(-100).reverse().map(view),
    summary,start,stop,pump,workInput,review,reviews,templates:()=>catalog.map(({type,category,title,description,paid})=>({type,category,title,description,paid:!!paid,
      ...(type===softwareType?{taskKinds:['development','bug-fix','code-review','testing','documentation','api-integration'],languages:['python','javascript','typescript','mixed'],
        requiredInputs:['taskKind','language','description','acceptanceCriteria'],acceptanceKinds:['file','contains','not-contains','sha256','json-equals','function','manual'],
        acceptanceModes:['manual',...(chain.supportsTrustV2&&(config.automatedSoftwareMaxBudget??automatedSoftwareDefaultMaxBudget)>=1000?['automated']:[])],
        automatedAcceptance:{maxBudget:chain.supportsTrustV2?(config.automatedSoftwareMaxBudget??automatedSoftwareDefaultMaxBudget):0,taskKinds:['development','bug-fix','testing'],
          minimumHiddenChecksPerFunction:2,requiresDistinctInputs:true,standaloneFunctionsOnly:true}}: {})}))};
}
