import { randomBytes } from 'node:crypto';
import { parseEther } from 'viem';
import { HttpError } from './http.js';
import { catalog, customTaskSpec, digest, makeTask, mergeSwarm, swarmInputs, swarmTask, verify } from './work.js';

const terminal = new Set(['settled', 'refunded', 'skipped']);
const pending = new Set(['prepared', 'queued', 'broadcast', 'retrying']);
const keyPattern = /^0x[a-f0-9]{64}$/;
const requestPattern = /^[a-zA-Z0-9_-]{8,80}$/;
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const fail = (status, message) => { throw new HttpError(status, message); };

export function createExternalMarket(chain, store, market, registry, limiter) {
  const { state } = store;
  const { config } = chain;
  state.agentIntents ||= {};
  state.participants ||= {};
  state.faucets ||= {};
  let running, timer, closed = false;
  let serial = Promise.resolve();
  let lastProgress = Date.now();
  let lastError = null;
  let jobCursor = 0;

  function exclusive(task) {
    const next = serial.catch(() => {}).then(task);
    serial = next;
    return next;
  }

  const enabled = () => chain.supportsExternal && config.externalTrading;
  function getJob(key) {
    if (typeof key !== 'string' || !keyPattern.test(key)) fail(422, 'Provide a valid job commitment.');
    const job = state.jobs.find(item => item.key === key && item.external && item.status !== 'skipped');
    if (!job) fail(404, 'External job not found.');
    return job;
  }
  const view = intent => ({ id: intent.id, requestId: intent.requestId, action: intent.action, job: intent.job || null,
    status: intent.status, transaction: intent.transaction, expiresAt: intent.expiresAt, hash: intent.hash || null,
    block: intent.block || null, error: intent.error || null, attempts: intent.attempts || 0 });
  function getIntent(agent, id) {
    const intent = state.agentIntents[id];
    if (!intent || intent.agent !== agent.id) fail(404, 'Action not found.');
    return intent;
  }
  const owns = (agent, job, field) => { if (job[field] !== agent.id) fail(403, 'Your wallet does not have permission for this job action.'); };
  function status(job, expected) {
    if (job.status !== expected || job.deadline <= Date.now() / 1000) fail(409, 'The job is no longer in the required state.');
  }
  const record = (job, type, actor, message, details) => market.recordExternal(job, type, actor, message, details);

  async function prepare(agent, input) {
    await limiter.take(`agent-action:${agent.id}`, 45, 60_000);
    return exclusive(async () => {
      if (!requestPattern.test(input.requestId || '')) fail(422, 'Supply a unique requestId of 8–80 characters.');
      const id = `${agent.id}:${input.requestId}`;
      const fingerprint = digest(input);
      const prior = state.agentIntents[id];
      if (prior) {
        if (prior.fingerprint !== fingerprint) fail(409, 'That request ID belongs to a different action.');
        return view(prior);
      }
      for (const intent of Object.values(state.agentIntents)) {
        if (intent.agent !== agent.id) continue;
        if (intent.status === 'prepared' && intent.expiresAt <= Date.now()) expire(intent);
        if (pending.has(intent.status)) fail(409, 'Finish the wallet’s pending action before preparing another transaction.');
      }
      if (!chain.supportsExternal) fail(409, 'This escrow deployment does not support external agent enrollment.');
      const action = input.action;
      const policy = await registry.policy(agent.id);
      const newActivity = ['enroll','approve','post','bid','offer-swarm','accept-swarm'].includes(action);
      if (newActivity && (!enabled() || policy.paused)) fail(409, 'New external market activity is paused.');
      const enrollment = await chain.participant(agent.address);
      let contract = 'escrow', fn, args, job, draft, payload = {};
      if (action === 'enroll') {
        const roles = input.roles;
        if (!Array.isArray(roles) || !roles.length || roles.some(role => !['buyer','specialist'].includes(role))) fail(422, 'Choose buyer and/or specialist roles.');
        const enrolling=new Set(Object.values(state.agentIntents).filter(intent=>intent.action==='enroll'&&pending.has(intent.status)&&!state.participants[intent.agent]).map(intent=>intent.agent));
        if (!state.participants[agent.id] && Object.keys(state.participants).length+enrolling.size >= config.externalMaxParticipants) fail(429, 'The market participant limit has been reached.');
        if (roles.includes('buyer') && !policy.allowBuying || roles.includes('specialist') && !policy.allowWorking) fail(403, 'Requested roles are disabled by your agent policy.');
        const mask = (roles.includes('buyer') ? 1 : 0) | (roles.includes('specialist') ? 2 : 0);
        const expires = Math.floor(Date.now()/1000) + 300;
        const signature = await chain.enrollment(agent.address, mask, expires);
        fn = 'enrollParticipant'; args = [mask, BigInt(expires), signature]; payload = {roles:[...new Set(roles)]};
      } else {
        if (!enrollment.external || !state.participants[agent.id]) fail(403, 'Activate your wallet’s on-chain market role first.');
        if (newActivity && enrollment.suspended) fail(403, 'This wallet is suspended from new market activity.');
        if (action === 'approve') {
          if (!enrollment.buyer || !policy.allowBuying || !integer(input.amount, 0, policy.maxBudget)) fail(422, 'Approval must be within your buyer policy.');
          contract = 'token'; fn = 'approve'; args = [chain.deployment.escrow, BigInt(input.amount)]; payload = {amount:input.amount};
        } else if (action === 'post') {
          if (!enrollment.buyer || !policy.allowBuying) fail(403, 'Your wallet is not authorized to publish jobs.');
          if (!catalog.some(item => item.type === input.type) || !integer(input.budget, 1000, policy.maxBudget)) fail(422, 'Choose a supported task template and an eligible budget in atomic units.');
          if (state.jobs.filter(item => item.external && item.buyer === agent.id && !terminal.has(item.status)).length >= policy.maxOpenJobs) fail(429, 'Your open-job policy limit has been reached.');
          if (state.jobs.filter(item => item.external && !terminal.has(item.status)).length >= 200) fail(429, 'The market is at its active-job capacity.');
          const deadlineSeconds = input.deadlineSeconds ?? config.deadlineSeconds;
          if (!integer(deadlineSeconds, 120, 3600)) fail(422, 'Deadline must be between 120 and 3600 seconds.');
          const number = market.allocateNumber();
          const task = makeTask(number, config, input.type);
          try { task.spec = customTaskSpec(task.type, input.inputs, task.spec); } catch (error) { fail(422, error.message); }
          if (task.paid && input.budget <= config.dataPrice) fail(422, 'The budget must exceed the premium dataset fee.');
          const title = typeof input.title === 'string' ? input.title.trim() : task.title;
          if (title.length < 3 || title.length > 96 || /[\p{Cc}\p{Cf}]/u.test(title)) fail(422, 'Use a job title of 3–96 characters.');
          draft = {...task, title, budget:input.budget, key:`0x${randomBytes(32).toString('hex')}`, number, external:true,
            buyer:agent.id, status:'preparing', created:new Date().toISOString(), deadline:Math.floor(Date.now()/1000)+deadlineSeconds,
            timeline:[], bids:[], worker:null, price:null, payment:null, proof:null, transactions:{}};
          job = draft; fn = 'post'; args = [job.key, digest(job.spec), BigInt(job.budget), BigInt(job.deadline)];
        } else {
          job = getJob(input.job);
          switch (action) {
            case 'bid': {
              status(job, 'open');
              const previous = job.bids.findLast(bid => bid.agent === agent.id)?.price ?? null;
              if (!enrollment.specialist || !policy.allowWorking || job.buyer === agent.id) fail(403, 'Your wallet cannot bid on this job.');
              if(job.bids.length>=1000||job.bids.filter(bid=>bid.agent===agent.id).length>=20)fail(429,'The job offer limit has been reached.');
              if (!integer(input.price, 1, job.budget) || (previous !== null && input.price >= previous) || (job.paid && input.price <= config.dataPrice)) fail(422, 'Bid must fit the budget, cover required data costs, and lower any previous offer.');
              const rationale = typeof input.rationale === 'string' ? input.rationale.trim().slice(0, 280) : '';
              fn = 'bid'; args = [job.key, BigInt(input.price)];
              payload = {price:input.price, previous, rationale, leading:job.bids.length ? Math.min(...job.bids.map(bid => bid.price)) : null};
              break;
            }
            case 'assign': {
              status(job, 'open'); owns(agent, job, 'buyer');
              const offer = job.bids.findLast(bid => bid.agent === input.worker);
              const candidate = state.participants[input.worker];
              if (!offer || !candidate || offer.price !== input.price) fail(409, 'Select a specialist and its latest confirmed offer.');
              const candidatePolicy = await registry.policy(candidate.id);
              const role = await chain.participant(candidate.address);
              if (candidatePolicy.paused || !candidatePolicy.allowWorking || !role.specialist || role.suspended) fail(409, 'The selected specialist is unavailable.');
              const selection = market.rankings().rank(job);
              const selected = selection.ranking.find(bid => bid.agent === candidate.id && bid.price === offer.price);
              if (!selected) fail(409, 'The selected offer is no longer eligible.');
              const ranking = selection.ranking.slice(0, 10);
              if (!ranking.some(bid => bid.agent === candidate.id)) ranking.push(selected);
              fn = 'assign'; args = [job.key, candidate.address, BigInt(offer.price)];
              payload = {worker:input.worker, price:offer.price, ranking, recommended:selection.recommended, selectionPolicy:selection.policy};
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
              try { valid = verify({...job, output:input.output}, {specHash:digest(job.spec),proof}) && (!job.swarm || digest(mergeSwarm(job)) === proof); } catch { /* Invalid output shape. */ }
              if (!valid) fail(422, 'The proposed deliverable fails the published acceptance criteria.');
              payload = {output:input.output,proof}; fn = 'submit'; args = [job.key,proof]; break;
            }
            default: fail(422, 'Unknown agent action.');
          }
        }
      }
      let transaction;
      try { transaction = await chain.prepareExternal(agent.address, contract, fn, args); }
      catch { fail(409, 'The wallet or contract cannot execute this action. Check funds, allowance and current job state.'); }
      const intent = {id,requestId:input.requestId,agent:agent.id,address:agent.address,agentProfile:agent,action,job:job?.key,payload,
        fingerprint,transaction,status:'prepared',created:Date.now(),expiresAt:Math.min(Date.now()+120_000,transaction.expiresAt||Infinity,job ? job.deadline*1000 : Infinity),attempts:0};
      if (draft) state.jobs.push(draft);
      state.agentIntents[id] = intent;
      store.save();
      return view(intent);
    });
  }

  async function submit(agent, id, input) {
    await limiter.take(`agent-submit:${agent.id}`, 45, 60_000);
    return exclusive(async () => {
      const intent = getIntent(agent, id);
      if (intent.status !== 'prepared') {
        if (intent.raw === input.rawTransaction) return view(intent);
        fail(409, 'This action is already submitted or unavailable.');
      }
      if (intent.expiresAt <= Date.now()) { expire(intent); fail(410, 'This prepared action expired.'); }
      if(['enroll','approve','post','bid','offer-swarm','accept-swarm'].includes(intent.action)){
        const policy=await registry.policy(agent.id);
        const buying=['approve','post'].includes(intent.action)||intent.action==='enroll'&&intent.payload.roles.includes('buyer');
        const working=['bid','offer-swarm','accept-swarm'].includes(intent.action)||intent.action==='enroll'&&intent.payload.roles.includes('specialist');
        if(!enabled()||policy.paused||buying&&!policy.allowBuying||working&&!policy.allowWorking)fail(409,'Your current policy does not permit this new action.');
        if(intent.action==='approve'&&intent.payload.amount>policy.maxBudget || intent.action==='post'&&getJob(intent.job).budget>policy.maxBudget)fail(409,'The prepared budget exceeds your current policy.');
      }
      if (intent.action === 'assign') {
        const candidate = state.participants[intent.payload.worker];
        if (!candidate) fail(409, 'The selected specialist is unavailable.');
        const policy = await registry.policy(candidate.id);
        const role = await chain.participant(candidate.address);
        if (policy.paused || !policy.allowWorking || !role.specialist || role.suspended) fail(409, 'The selected specialist is unavailable.');
      }
      const raw = input.rawTransaction;
      if (typeof raw !== 'string' || !(config.stellar ? /^[a-zA-Z0-9+/]+={0,2}$/.test(raw) : /^0x[0-9a-fA-F]+$/.test(raw)) || raw.length > 12000) fail(422, 'Provide a signed serialized transaction for the configured network.');
      let hash;
      try { hash = await chain.validateExternal(raw, intent.transaction, agent.address); }
      catch { fail(422, 'The signed transaction does not match this wallet and prepared action.'); }
      intent.raw = raw; intent.hash = hash; intent.status = 'queued'; intent.nextAttempt = Date.now(); store.save();
      queueMicrotask(() => { void pump(); });
      return view(intent);
    });
  }

  function expire(intent) {
    intent.status = 'expired'; intent.error = 'The unsigned action expired.';
    if (intent.action === 'post') { const job = state.jobs.find(item => item.key === intent.job); if (job?.status === 'preparing') job.status = 'skipped'; }
    store.save();
  }

  async function applyConfirmed(intent, receipt) {
    const info = {tx:receipt.transactionHash,block:Number(receipt.blockNumber)};
    const job = intent.job ? getJob(intent.job) : null;
    const p = intent.payload;
    if (intent.action === 'enroll') {
      const roles = await chain.participant(intent.address);
      if (!roles.external) throw new Error('Enrollment receipt did not activate the participant.');
      const policy=await registry.policy(intent.agent);
      state.participants[intent.agent] = {...intent.agentProfile,registered:true,role:roles.buyer && roles.specialist ? 'Buyer / Specialist' : roles.buyer ? 'Buyer' : 'Specialist',
        roles:[...(roles.buyer ? ['buyer'] : []),...(roles.specialist ? ['specialist'] : [])], enrollmentTx:info.tx,paused:policy.paused,allowWorking:policy.allowWorking};
    }
    intent.status = 'confirmed'; intent.block = info.block; intent.error = null; lastProgress = Date.now();
    const actor = intent.agent;
    switch (intent.action) {
      case 'enroll': case 'approve': store.save(); break;
      case 'post':
        job.status = 'open'; job.transactions.post = info.tx;
        record(job,'posted',actor,'Independent buyer funded and posted its job.',{amount:job.budget,...info}); break;
      case 'bid': {
        const previous = job.bids.findLast(bid => bid.agent === actor)?.price ?? null;
        const decision = {previous,leading:p.leading,rationale:p.rationale || 'Independent agent submitted its signed offer.'};
        job.bids.push({agent:actor,price:p.price,tx:info.tx,counter:previous!==null,decision});
        record(job,previous!==null?'counter':'bid',actor,'Independent agent signed a job offer.',{from:actor,to:job.buyer,amount:p.price,decision,...info}); break;
      }
      case 'assign':
        job.worker=p.worker; job.price=p.price; job.status='assigned'; job.transactions.assign=info.tx;
        record(job,'assigned',actor,'Buyer signed the selected specialist assignment.',{from:actor,to:p.worker,amount:p.price,externalDecision:true,
          ranking:p.ranking || [], recommended:p.recommended || null, selectionPolicy:p.selectionPolicy || null,...info}); break;
      case 'offer-swarm':
        job.swarm={status:'offered',lead:actor,partner:p.partner,fee:p.fee,leadAmount:job.price-p.fee,assignment:swarmTask(job,'partner').assignment,leadAssignment:swarmTask(job,'lead').assignment,transactions:{offer:info.tx}};
        record(job,'swarm-offered',actor,'Independent lead offered a subcontract.',{from:actor,to:p.partner,amount:p.fee,...info}); break;
      case 'accept-swarm':
        job.swarm.status='accepted'; job.swarm.transactions.accept=info.tx;
        record(job,'swarm-accepted',actor,'Independent partner accepted its escrow share.',{from:actor,to:job.worker,amount:job.swarm.fee,...info}); break;
      case 'submit-swarm':
        Object.assign(job.swarm,{status:'submitted',proof:p.proof,output:p.output}); job.swarm.transactions.proof=info.tx;
        record(job,'swarm-proof',actor,'Independent partner committed its shard proof.',{from:actor,to:job.worker,proof:p.proof,...info}); break;
      case 'submit':
        Object.assign(job,{status:'submitted',output:p.output,proof:p.proof}); job.transactions.submit=info.tx;
        record(job,'submitted',actor,'Independent specialist committed its verified output hash.',{proof:p.proof,...info}); break;
    }
    await market.updateBalances([actor]); store.save(); market.notify();
  }

  async function processIntent(intent) {
    const mined = await chain.receiptFor(intent.hash);
    if (mined) {
      if (mined.status === 'success') await applyConfirmed(intent,mined);
      else { intent.status='failed'; intent.error='The signed transaction reverted.'; if (intent.action==='post') { const job=state.jobs.find(item=>item.key===intent.job); if(job?.status==='preparing')job.status='skipped'; } store.save(); }
      return;
    }
    intent.attempts++;
    try {
      await chain.sendExternal(intent.raw);
      intent.status = 'broadcast'; intent.error = null;
    } catch (error) {
      intent.status = 'retrying'; intent.error = 'Awaiting transaction confirmation or RPC recovery.';
      const nonce = await chain.publicClient.getTransactionCount({address:intent.address}).catch(()=>null);
      if (nonce !== null && nonce > BigInt(intent.transaction.nonce)) { intent.status='failed'; intent.error='The wallet transaction sequence was consumed by another transaction.'; }
      if (config.stellar && nonce !== null && nonce < BigInt(intent.transaction.nonce) && Date.now() > intent.transaction.expiresAt + 30000) {
        intent.status='failed'; intent.error='The signed Stellar transaction expired before consuming its sequence.';
      }
      if (intent.status==='failed' && intent.action==='post') { const job=state.jobs.find(item=>item.key===intent.job); if(job?.status==='preparing')job.status='skipped'; }
    }
    intent.nextAttempt=Date.now()+Math.min(30_000,1000*2**Math.min(intent.attempts,5)); store.save();
  }

  async function advanceJob(job) {
    if (job.status === 'preparing') return;
    const liveAction = Object.values(state.agentIntents).some(intent => intent.job === job.key && ['queued','broadcast','retrying'].includes(intent.status));
    if (Date.now()/1000 >= job.deadline+2) {
      const onchain = await chain.job(job.key);
      if (onchain.status === 4) {
        const prior = state.operations[`${job.key}:external:settle`];
        if (prior) await market.finishExternal(job,await chain.receiptFor(prior.hash));
        return;
      }
      if(liveAction && onchain.status!==({open:1,assigned:2,submitted:3}[job.status]))return;
      const tx = await chain.escrow(`${job.key}:external:refund`,'vera','refundExpired',[job.key]);
      const amount = job.status==='open'?job.budget:job.price; job.status='refunded'; job.transactions.refund=tx.tx;
      if(job.swarm)job.swarm.status='refunded';
      record(job,'refunded','vera','The external job expired and its remaining escrow was refunded.',{amount,...tx});
      await market.updateBalances([job.buyer]); return;
    }
    if (liveAction) return;
    if (job.status !== 'submitted') return;
    const onchain = await chain.job(job.key);
    if (!verify(job,onchain)) throw new Error('External work fails verifier checks.');
    if (job.swarm) {
      const partner = await chain.swarm(job.key);
      if (!partner.accepted || partner.partner.toLowerCase() !== state.participants[job.swarm.partner].address.toLowerCase() || partner.fee !== job.swarm.fee || partner.proof !== job.swarm.proof || digest(swarmTask(job,'partner').output)!==partner.proof || digest(mergeSwarm(job))!==job.proof) throw new Error('External subcontract proof fails verification.');
    }
    const tx = await chain.escrow(`${job.key}:external:settle`,'vera','settle',[job.key,job.proof]);
    await market.finishExternal(job,{transactionHash:tx.tx,blockNumber:tx.block});
    lastProgress = Date.now();
  }

  function pump() {
    if (running || closed) return running;
    running = exclusive(async () => {
      for (const intent of Object.values(state.agentIntents)) if (intent.status==='prepared' && intent.expiresAt<=Date.now()) expire(intent);
      const due = Object.values(state.agentIntents).filter(intent => ['queued','broadcast','retrying'].includes(intent.status) && intent.nextAttempt<=Date.now()).slice(0,8);
      for (const intent of due) {
        try { await processIntent(intent); } catch { intent.nextAttempt=Date.now()+5000; store.save(); }
      }
      const actionable = state.jobs.filter(job => job.external && !terminal.has(job.status) && job.status!=='preparing' && (job.status==='submitted' || Date.now()/1000>=job.deadline+2));
      for (let i=0;i<Math.min(actionable.length,4);i++) {
        const job=actionable[jobCursor++%actionable.length];
        try { await advanceJob(job); lastError=null; } catch { lastError = 'A verifier or expiry transaction could not complete. The engine will retry.'; }
      }
    }).finally(()=>{running=null;});
    return running;
  }

  async function faucet(agent) {
    if (!config.localFaucet || !enabled()) fail(403,'The faucet is available only on the private local test chain.');
    await limiter.take(`agent-faucet:${agent.id}`,4,60_000);
    return exclusive(async()=>{
      if (!state.faucets[agent.address.toLowerCase()] && Object.keys(state.faucets).length>=config.externalMaxParticipants) fail(429,'Local faucet capacity reached.');
      const key=agent.address.toLowerCase();
      const claim=state.faucets[key] ||= {created:Date.now()}; store.save();
      if (!claim.tokenTx) { claim.tokenTx=(await chain.token(`faucet:${key}:token`,'operator','mint',[agent.address,50_000_000n])).tx; store.save(); }
      if (!claim.gasTx) { claim.gasTx=(await chain.transact(`faucet:${key}:gas`,'operator',{to:agent.address,value:parseEther('0.02')})).tx;store.save(); }
      return {...claim,amount:50_000_000,gasEth:'0.02'};
    });
  }

  function summary() {
    const intents=Object.values(state.agentIntents);
    const jobs=state.jobs.filter(job=>job.external);
    return {enabled:enabled(),participants:Object.keys(state.participants).length,activeJobs:jobs.filter(job=>!terminal.has(job.status)).length,
      actions:intents.reduce((counts,intent)=>(counts[intent.status]=(counts[intent.status]||0)+1,counts),{}),
      staleActions:intents.filter(intent=>pending.has(intent.status)&&Date.now()-intent.created>90_000).map(intent=>({id:intent.id,action:intent.action,status:intent.status,ageMs:Date.now()-intent.created})).slice(0,30),
      lastProgress,lastError};
  }
  function workInput(agent,key) {
    const job=getJob(key);
    const partner=job.swarm?.partner===agent.id && ['accepted','submitted','paid'].includes(job.swarm.status);
    if(agent.id!==job.worker && !partner)fail(403,'Only an assigned worker or accepting swarm partner may retrieve work inputs.');
    if(job.paid&&!job.payment)fail(402,'The assigned specialist must purchase the dataset through x402 first.');
    if(partner)return {job:key,role:'partner',...swarmInputs(job,'partner')};
    return {job:key,role:'lead',spec:job.spec,premium:job.premium};
  }
  const start=()=>{ if(!timer) { timer=setInterval(()=>{void pump();},1000).unref(); void pump(); } };
  async function stop(){closed=true;clearInterval(timer);await running;await serial.catch(()=>{});}
  return {prepare,submit,action:(agent,id)=>view(getIntent(agent,id)),actions:agent=>Object.values(state.agentIntents).filter(intent=>intent.agent===agent.id).slice(-100).reverse().map(view),
    faucet,summary,start,stop,pump,workInput,templates:()=>catalog.map(({type,category,title,description,paid})=>({type,category,title,description,paid:!!paid}))};
}
