import { HttpError } from './http.js';

const DAY = 86400000;
const MONTH = 30 * DAY;
const pending = new Set(['prepared','queued','broadcast','retrying']);
const active = new Set(['preparing','blocked','open','assigned','submitted','disputed']);
const validMoney = amount => Number.isSafeInteger(amount) && amount > 0;

/** All marketplace spending uses the existing single-writer journal. A
 * reservation is saved before a signable transaction or payment is issued.
 * Unknown transactions remain reserved until their outcome is reconciled. */
export function createFinancialGuard(store, registry, legacyCommitments = []) {
  const { state } = store;
  const entries = state.financialCommitments ||= {};
  const approvals = state.financialApprovals ||= {};
  const alerts = state.financialAlerts ||= [];
  let serial = Promise.resolve();

  function exclusive(operation) {
    const next = serial.catch(() => {}).then(operation);
    serial = next;
    return next;
  }

  function sync() {
    let changed = false;
    const timestamps = new Map();
    for (const event of state.events) {
      if (['settled','x402'].includes(event.type) && event.tx) timestamps.set(`${event.type}:${event.job}`, Date.parse(event.time));
    }
    function reconcile(id, fields, phase, settledAt) {
      if (!validMoney(fields.amount)) return;
      if (!entries[id] || entries[id].phase !== phase || Object.entries(fields).some(([key,value]) => entries[id][key] !== value) ||
          phase === 'spent' && !entries[id]?.settledAt) changed = true;
      const entry = entries[id] ||= { id, ...fields, created: Date.now() };
      Object.assign(entry, fields, { phase });
      if (phase === 'spent') entry.settledAt ||= settledAt || Date.now();
    }
    function markReleased(id) {
      if (entries[id] && entries[id].phase !== 'released') {
        entries[id].phase = 'released';
        changed = true;
      }
    }
    for (const job of state.jobs.filter(item => item.external)) {
      const postId = `post:${job.key}`;
      if(job.projectId&&job.status==='preparing')continue; // the parent is reserved atomically until confirmation
      if (active.has(job.status) || job.status === 'settled') {
        const amount = job.status==='settled'&&job.disputeResolution?job.disputeResolution.workerAmount:['assigned','submitted','disputed','settled'].includes(job.status) ? job.price : job.budget;
        reconcile(postId, { agent:job.buyer, job:job.key, action:'post', amount },
          job.status === 'settled' ? 'spent' : 'reserved', timestamps.get(`settled:${job.key}`));
      } else if (['refunded','skipped'].includes(job.status)) markReleased(postId);
      const swarmId = `swarm:${job.key}`;
      if (job.swarm && job.status !== 'refunded') {
        reconcile(swarmId, {agent:job.swarm.lead || job.worker,job:job.key,action:'offer-swarm',amount:job.swarm.fee},
          job.status === 'settled' ? 'spent' : 'reserved', timestamps.get(`settled:${job.key}`));
      } else if (job.status === 'refunded') markReleased(swarmId);
      const paymentId = `x402:${job.key}`;
      const payment = state.paymentReservations?.[job.key];
      if (job.payment) {
        reconcile(paymentId, {agent:job.worker,job:job.key,action:'x402',amount:job.payment.amount},
          'spent', timestamps.get(`x402:${job.key}`));
      } else if (payment && ['reserved','pending','settled'].includes(payment.state)) {
        reconcile(paymentId, {agent:job.worker,job:job.key,action:'x402',amount:payment.amount},
          payment.state === 'settled' ? 'spent' : 'reserved', payment.updated);
      } else if(job.authorization?.payload?.authorization && state.operations[`x402:${job.authorization.payload.authorization.nonce}`]){
        const amount=Number(job.authorization.payload.authorization.value);
        if(!entries[paymentId])reconcile(paymentId,{agent:job.worker,job:job.key,action:'x402',amount},'reserved');
      }
    }
    if (changed) store.save();
  }

  // A crash before a prepared intent was persisted cannot have issued usable
  // transaction data. Recover just those abandoned provisional reservations.
  sync();
  for (const entry of Object.values(entries)) {
    if (entry.phase !== 'reserved') continue;
    const job = state.jobs.find(item => item.key === entry.job);
    if (['post','post-project'].includes(entry.action) && !job ||
        entry.action === 'offer-swarm' && !job?.swarm && !Object.values(state.agentIntents || {}).some(intent =>
          intent.job === entry.job && intent.action === 'offer-swarm' && (pending.has(intent.status)||intent.financialUncertain)) ||
        entry.action === 'x402' && !job?.payment && !job?.authorization && (!state.paymentReservations?.[entry.job] || state.paymentReservations[entry.job].state==='released')) {
      entry.phase = 'released';
    }
  }
  store.save();

  function usage(agent, job, exceptId, now = Date.now()) {
    sync();
    const totals = { perTask:0, daily:0, monthly:0, reserved:0 };
    for (const entry of Object.values(entries)) {
      if (entry.agent !== agent || entry.id === exceptId || entry.phase === 'released') continue;
      if (entry.job === job) totals.perTask += entry.amount;
      if (entry.phase === 'reserved') totals.reserved += entry.amount;
      if (entry.phase === 'reserved' || entry.settledAt > now-DAY) totals.daily += entry.amount;
      if (entry.phase === 'reserved' || entry.settledAt > now-MONTH) totals.monthly += entry.amount;
    }
    // Imported legacy holds stay conservative until independently reconciled.
    // Historical spend retains its original rolling-window timestamp.
    for (const entry of legacyCommitments) {
      if (entry.agent !== agent) continue;
      if (entry.phase === 'reserved') totals.reserved += entry.amount;
      if (entry.phase === 'reserved' || entry.settledAt > now-DAY) totals.daily += entry.amount;
      if (entry.phase === 'reserved' || entry.settledAt > now-MONTH) totals.monthly += entry.amount;
    }
    return totals;
  }

  function flag({agent,job,requestId,kind,amount,limit,message,violation=false}) {
    const id = `${agent}:${requestId}:${kind}`;
    if (alerts.some(alert => alert.id === id)) return;
    const created=Date.now();
    alerts.push({id,agent,job:job || null,kind,amount,limit,message,violation,created});
    const recent=alerts.filter(alert=>alert.agent===agent&&alert.violation&&alert.created>created-DAY);
    if(violation&&recent.length>=3&&!alerts.some(alert=>alert.agent===agent&&alert.kind==='repeated-limit-violations'&&alert.created>created-DAY)) {
      alerts.push({id:`${id}:repeated`,agent,job:job || null,kind:'repeated-limit-violations',message:'At least three distinct financial-limit violations within 24 hours.',created});
    }
    if(alerts.length>5000)alerts.splice(0,alerts.length-5000);
    store.save();
  }

  function checkApproval(agent, request, policy, exposure) {
    const approvalId=`${agent}:${request.requestId}`;
    const approval=approvals[approvalId];
    if (approval && approval.fingerprint !== request.fingerprint) throw new HttpError(409,'That request ID belongs to a different financial approval.');
    if (policy.approvalThreshold === null || policy.approvalThreshold === undefined || exposure <= policy.approvalThreshold) return;
    if (!policy.ownerManaged) throw new HttpError(403,'A linked human owner is required for this expenditure.');
    if (approval?.status === 'approved' && approval.expiresAt > Date.now()) return;
    if (approval?.status === 'rejected') throw new HttpError(403,'The human owner rejected this expenditure.');
    if (approval && approval.expiresAt <= Date.now()) throw new HttpError(410,'The spending approval expired. Use a new request ID.');
    if (!approval) {
      approvals[approvalId]={id:approvalId,agent,requestId:request.requestId,fingerprint:request.fingerprint,
        action:request.action,job:['post','post-project'].includes(request.action)?null:request.job,amount:request.amount,
        title:request.title || null,description:request.description || null,status:'pending',created:Date.now(),expiresAt:Date.now()+3600000};
      store.save();
    }
    throw new HttpError(428,`Human approval required for request ${request.requestId}.`);
  }

  async function reserve(agent, request) {
    return exclusive(async()=>{
      if (!validMoney(request.amount)) throw new HttpError(422,'Invalid financial commitment.');
      const policy=await registry.policy(agent);
      if (policy.paused || (['post','post-project'].includes(request.action) ? !policy.allowBuying : !policy.allowWorking)) throw new HttpError(403,'Agent policy disallows this expenditure.');
      const existing=entries[request.id];
      if(existing&&existing.phase!=='released'&&(existing.agent!==agent||existing.amount!==request.amount||existing.job!==request.job))
        throw new HttpError(409,'This financial commitment is already reserved.');
      if(existing?.phase==='spent')return existing;
      const totals=usage(agent,request.job,request.id);
      for(const [kind,used,limit] of [['per-task-limit',totals.perTask,policy.maxBudget],['daily-limit',totals.daily,policy.dailyLimit],['monthly-limit',totals.monthly,policy.monthlyLimit]]){
        if(used+request.amount>limit){
          flag({agent,job:request.job,requestId:request.requestId,kind,amount:used+request.amount,limit,message:`Spending exceeds the ${kind}.`,violation:true});
          throw new HttpError(422,`Spending exceeds the ${kind}.`);
        }
      }
      checkApproval(agent,request,policy,totals.perTask+request.amount);
      const entry=entries[request.id]={id:request.id,agent,job:request.job,action:request.action,amount:request.amount,
        created:existing?.created || Date.now(),phase:'reserved'};
      store.save();
      return entry;
    });
  }

  function release(id) {
    if (entries[id]?.phase==='reserved') { entries[id].phase='released';store.save(); }
  }

  function spent(id,amount) {
    if (entries[id]) { Object.assign(entries[id],{phase:'spent',amount,settledAt:entries[id].settledAt || Date.now()});store.save(); }
  }

  async function decide(user,agent,id,approved) {
    return exclusive(async()=>{
      await registry.requireOwner(user,agent);
      if(typeof id!=='string'||!/^[A-Za-z0-9_-]{8,80}$/.test(id))throw new HttpError(422,'Invalid spending approval request ID.');
      const approval=approvals[`${agent}:${id}`];
      if(!approval)throw new HttpError(404,'Spending approval not found.');
      if(typeof approved!=='boolean')throw new HttpError(422,'Provide an approval decision.');
      const status=approved?'approved':'rejected';
      if(approval.status===status)return approval;
      if(approval.status!=='pending'||approval.expiresAt<=Date.now())throw new HttpError(409,'This approval is no longer pending.');
      Object.assign(approval,{status,decidedAt:Date.now()});store.save();return approval;
    });
  }

  function bidFlags(agent,job,price,requestId) {
    const flags=[];
    const latest=new Map(job.bids.filter(bid=>bid.tx&&bid.agent!==agent).map(bid=>[bid.agent,bid.price]));
    const peers=[...latest.values()].sort((a,b)=>a-b);
    if(price>=job.budget*0.9 || peers.length>=2&&price>=peers[Math.floor(peers.length/2)]*1.5)flags.push('unusually-high-bid');
    if(state.events.filter(event=>event.actor===agent&&event.job===job.key&&['bid','counter'].includes(event.type)&&Date.parse(event.time)>Date.now()-60000).length>=3)flags.push('rapid-repeated-bids');
    for(const kind of flags)flag({agent,job:job.key,requestId,kind,amount:price,limit:job.budget,message:kind==='unusually-high-bid'?'Offer is near the budget ceiling or far above comparable offers.':'Several offers from this agent arrived within one minute.'});
    return flags;
  }

  function report(agent) {
    return {usage:usage(agent),approvals:Object.values(approvals).filter(item=>item.agent===agent).slice(-100).reverse(),
      alerts:alerts.filter(item=>item.agent===agent).slice(-100).reverse()};
  }

  const reservePayment=(job,amount)=>reserve(job.worker,{id:`x402:${job.key}`,job:job.key,action:'x402',amount,
    requestId:`x402_${job.key.slice(2)}`,fingerprint:`${job.key}:${amount}`,title:'Index dataset purchase'});

  return {exclusive,reserve,reservePayment,release,spent,flag,bidFlags,decide,report,usage,reconcile:sync,
    incidents:()=>alerts.slice(-50).reverse(),pendingApprovals:()=>Object.values(approvals).filter(item=>item.status==='pending'&&item.expiresAt>Date.now()).length};
}
