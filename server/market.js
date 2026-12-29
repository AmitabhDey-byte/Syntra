import { EventEmitter } from 'node:events';
import { randomBytes, randomInt } from 'node:crypto';
import { agents } from './config.js';
import { deliver, digest, makeTask, mergeSwarm, swarmTask, verify } from './work.js';
import { economyGraph, negotiationView } from './intelligence.js';
import { createMarketRanker, eligibleSpecialist, skillMatches } from './matching.js';
import { acceptsBids,distinctWorkerProject,reservedSiblingWallets,workerWallet } from './job-lifecycle.js';
import { holdForDispute } from './review-policy.js';
import { updateReputation, reputationFor } from './reputation.js';
import { projectView } from './collaboration.js';

const terminal = new Set(['settled', 'refunded', 'skipped']);
const specialists = agents.filter(agent => agent.role === 'Specialist');
const publicAgent = ({ bias, ...agent }) => agent;

const specialties = {
  atlas: ['Escrow funding', 'Data quality'], lyra: ['Task sourcing', 'Intelligence'],
  cipher: ['Record cleanup', 'Invoice reconciliation'], bloom: ['Anomaly detection', 'Signal classification'],
  flint: ['Competitive bids', 'Data delivery'], vera: ['Proof verification', 'Refunds'], index: ['Data sales', 'x402'],
};
const strategies = {
  atlas: 'Funds data-quality and finance tasks. Selects the candidate with the lowest price after adjusting for category track record.',
  lyra: 'Funds anomaly detection and support classification. Reclaims budget above the winning bid once a specialist is assigned.',
  cipher: 'Quotes most competitively on ledger reconciliation and record cleanup. Uses recent results in each category to adjust its future offers.',
  bloom: 'Prices demand analytics and support classification aggressively. Factors the Index dataset fee into its floor before it counterbids on premium work.',
  flint: 'Favors price competition on record cleanup and support classification. Lowers its offer when a competitor leads and its floor still leaves room.',
  vera: 'Checks the published inputs and the exact committed output. Authorizes release only after the deliverable meets its job-specific tests.',
  index: 'Offers the same committed dataset at a fixed price for each demand-anomaly job. Delivers the records when the assigned worker’s x402 payment settles.',
};

export function createMarket(chain, store, payments) {
  const { config } = chain;
  const { state } = store;
  state.participants ||= {};
  state.jobSequence ||= state.jobs.reduce((max,job)=>Math.max(max,job.number||0),0);
  const updates = new EventEmitter();
  updates.setMaxListeners(0);
  let tick;
  let timer;
  let cursor = 0;
  let evidenceCursor = 0;
  const verifiedTerminalReceipts = new Map();
  let directoryRefresh, lastDirectoryRefresh = -Infinity;
  let deferredFunding;
  let lastError;
  const balanceReads = new Map();
  const balanceCheckedAt = new Map();
  const balanceObservedAt = new Map();
  const balanceRefreshMs = 15_000;
  const mayCreateDemo=()=>config.newJobs!==false&&config.autorun&&chain.demoFunding?.status!=='paused'&&chain.indexReady!==false;
  function refreshReputation(){
    if(updateReputation(state,chain.accounts?.vera?.address,chain.deployment?.escrow))store.save();
  }

  function record(job, type, actor, message, details = {}) {
    const time = new Date().toISOString();
    const event = { id: ++state.seq, job: job?.key, type, actor, time, message, ...details };
    if (job) job.timeline.push(event.id);
    state.events.push(event);
    refreshReputation();
    lastError = undefined;
    store.save();
    updates.emit('confirmed', event, job);
    updates.emit('change');
  }

  const balanceDue = (id,maxAge=balanceRefreshMs) => Date.now() - (balanceCheckedAt.get(id) || 0) >= maxAge;

  async function refreshBalance(id, address, force = false, maxAge=balanceRefreshMs) {
    const pending = balanceReads.get(id);
    if (pending) {
      await pending;
      if (force) return refreshBalance(id, address, force,maxAge);
      return;
    }
    if (!force && !balanceDue(id,maxAge)) return;
    if (balanceReads.size >= 4) {
      await Promise.race(balanceReads.values());
      return refreshBalance(id, address, force,maxAge);
    }
    const read = (async () => {
      try {
        const value = address ? await chain.balanceAddress(address) : await chain.balance(id);
        if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid wallet balance');
        state.wallets[id] = value;
        balanceObservedAt.set(id, Date.now());
      } catch { /* Keep the last observed balance when Stellar is unavailable. */ }
      finally { balanceCheckedAt.set(id, Date.now()); }
    })();
    balanceReads.set(id, read);
    try { await read; }
    finally { if (balanceReads.get(id) === read) balanceReads.delete(id); }
  }

  async function updateBalances(ids) {
    for (const id of new Set(ids)) await refreshBalance(id, state.participants[id]?.address, true);
  }

  function balanceProfile(agent) {
    return { ...agent, balance:state.wallets[agent.id] ?? null, balanceUpdatedAt:balanceObservedAt.get(agent.id) || null };
  }

  async function refreshProfile(agent) {
    await refreshBalance(agent.id, agent.registered ? agent.address : undefined);
    return profile(agent.id) || {...balanceProfile(agent),reputation:reputationFor(state,agent.id)};
  }

  async function runtimeProfile(agent) {
    await refreshBalance(agent.id,agent.address,false,60_000);
    const {id,address,roles,balance,registered}=balanceProfile(state.participants[agent.id]||agent);
    return {id,address,roles,balance,registered};
  }

  async function refreshListedBalances(registrations) {
    // Rotate through stale wallets without letting directory traffic fan out an entire registry.
    const candidates = [...registrations, ...agents].filter(agent => balanceDue(agent.id))
      .sort((a,b) => (balanceCheckedAt.get(a.id) || 0) - (balanceCheckedAt.get(b.id) || 0)).slice(0, 4);
    const before=candidates.map(agent=>state.wallets[agent.id]);
    await Promise.all(candidates.map(agent => refreshBalance(agent.id, agent.registered ? agent.address : undefined)));
    if(candidates.some((agent,index)=>before[index]!==state.wallets[agent.id]))updates.emit('change');
  }

  function refreshMarketBalances(registrations=Object.values(state.participants)) {
    if(directoryRefresh)return directoryRefresh;
    if(Date.now()-lastDirectoryRefresh<balanceRefreshMs)return Promise.resolve();
    lastDirectoryRefresh=Date.now();
    directoryRefresh=refreshListedBalances(registrations).finally(()=>{directoryRefresh=null;});
    return directoryRefresh;
  }

  async function refreshDirectory(registrations) {
    await refreshMarketBalances(registrations);
    return registrations.map(agent => profile(agent.id) || {...balanceProfile(agent),reputation:reputationFor(state,agent.id)});
  }

  const allAgents = () => [...agents.map(agent => ({ ...agent, address: chain.accounts[agent.id].address })), ...Object.values(state.participants)];
  const rankings = () => {
    refreshReputation();
    return createMarketRanker(state, allAgents().map(agent => ({
      ...agent, specialties: specialties[agent.id] || agent.specialties || [], reputation:reputationFor(state,agent.id),
    })), { dataPrice: config.dataPrice });
  };
  const allocateNumber = () => { state.jobSequence++; store.save(); return state.jobSequence; };

  function jobView(job, detailed = false, includeSoftwareArtifacts = false, includeHiddenCriteria = false) {
    const { premium, authorization, taskStep, output, plans, negotiationPlans, swarm, swarmSkipped, reviewDecision, reputationParties, ...view } = job;
    if(reviewDecision){const {reason,...publicDecision}=reviewDecision;view.reviewDecision=includeHiddenCriteria?reviewDecision:publicDecision;}
    if (swarm) {
      const { output: partnerOutput, ...publicSwarm } = swarm;
      view.swarm = { ...publicSwarm, ...(detailed && partnerOutput ? { output: partnerOutput } : {}) };
    }
    view.acceptsBids=acceptsBids(state,job);
    if(job.type==='software'){
      view.verificationStatus ||= 'PENDING';
      const {sourceFiles,hiddenAcceptanceCriteria,...publicSpec}=job.spec||{};
      view.spec=includeSoftwareArtifacts?{...publicSpec,sourceFiles}:publicSpec;
      view.hasSourceFiles=Object.keys(sourceFiles||{}).length>0;
      if(job.spec?.delegation==='lead')view.delegation='lead';
      if(hiddenAcceptanceCriteria?.length)view.hiddenCriteriaCount=hiddenAcceptanceCriteria.length;
      if(includeHiddenCriteria&&hiddenAcceptanceCriteria?.length)view.hiddenAcceptanceCriteria=hiddenAcceptanceCriteria;
      if(detailed){
        const reports=(state.veraReports||[]).filter(entry=>entry.report.jobId===job.key);
        view.verificationAttempts=reports.filter(entry=>entry.report.phase==='preflight').length;
        view.verificationAttemptEvidence=reports.slice(-5);
        if(includeHiddenCriteria)view.verificationHistory=reports;
      }
    }
    return detailed ? {
      ...view, output:job.type==='software'&&!includeSoftwareArtifacts?undefined:output, timeline: state.events.filter(event => job.timeline.includes(event.id)),
      ...(job.projectId?{project:projectView(state,job.projectId,chain.accounts?.vera?.keypair)}:{}),
      ...(job.leadProjectId?{leadProject:projectView(state,job.leadProjectId,chain.accounts?.vera?.keypair)}:{}),
      ...(job.status === 'open' ? { selection: rankings().rank(job) } : {}),
    } : { ...view, spec: undefined, timeline: undefined };
  }

  function graph() {
    return { chainId: config.chainId, symbol: config.symbol, decimals: 6, ...economyGraph(state, allAgents(), { ...chain.accounts, ...state.participants }, chain.deployment.escrow) };
  }

  function networkView() {
    return {
        network:'stellar:testnet',
        ...(chain.deployment.reviewPolicy?{reviewPolicy:chain.deployment.reviewPolicy}:{}),
        name: config.name, chainId: config.chainId, symbol: config.symbol, explorer: config.explorer,
        escrow: chain.deployment.escrow, token: chain.deployment.token, deploymentTx: chain.deployment.escrowTx, swarmSupport: chain.supportsSwarm, externalSupport: chain.supportsExternal && config.externalTrading, trustVersion:chain.deployment.trustVersion||1,
        newJobs:config.newJobs!==false,
        ...(chain.demoFunding?{demoFunding:chain.demoFunding.status,indexReady:chain.indexReady}:{}),
    };
  }

  function snapshot() {
    refreshReputation();
    const jobs = state.jobs.filter(job => job.status !== 'preparing' && job.status !== 'skipped');
    const settled = jobs.filter(job => job.status === 'settled');
    const purchases = jobs.filter(job => job.payment);
    return {
      network:networkView(),
      status: lastError ? 'recovering' : timer || jobs.some(job=>job.external&&!terminal.has(job.status)) ? 'running' : 'idle',
      rules: { deadlineSeconds: config.deadlineSeconds, dataPrice: config.dataPrice, jobLimit: config.limit },
      pipeline: Object.fromEntries(['posted','bid','counter','assigned','x402','swarm-offered','swarm-accepted','swarm-proof','submitted','settled','refunded']
        .map(type => [type, state.events.filter(event => event.type === type).length])),
      stats: {
        agents: allAgents().length, active: jobs.filter(job => !terminal.has(job.status)).length,
        externalAgents: Object.keys(state.participants).length, externalJobs: jobs.filter(job => job.external).length,
        settled: settled.length, volume: settled.reduce((sum, job) => sum + (job.disputeResolution?.workerAmount??job.price), 0),
        payments: purchases.length, paymentVolume: purchases.reduce((sum, job) => sum + job.payment.amount, 0),
        bids: state.events.filter(event => event.type === 'bid' || event.type === 'counter').length,
        swarms: jobs.filter(job => job.swarm && job.swarm.status !== 'planning').length,
        completedSwarms: settled.filter(job => job.swarm?.status === 'paid').length,
        swarmPartnerVolume: settled.reduce((sum, job) => sum + (job.swarm?.status === 'paid' ? job.swarm.fee : 0), 0),
      },
      agents: allAgents().map(agent => {
        const won = settled.filter(job => job.worker === agent.id);
        const partnered = settled.filter(job => job.swarm?.partner === agent.id && job.swarm.status === 'paid');
        return {
          ...balanceProfile(publicAgent(agent)), address: agent.address, specialties: specialties[agent.id] || agent.specialties || [],
          reputation: reputationFor(state,agent.id),
          settled: won.length, earned: won.reduce((sum, job) => sum + (job.disputeResolution?.workerAmount??job.price) - (job.swarm?.status === 'paid' ? job.swarm.fee : 0), 0) + partnered.reduce((sum, job) => sum + job.swarm.fee, 0),
          swarmJobs: partnered.length, swarmEarned: partnered.reduce((sum, job) => sum + job.swarm.fee, 0),
          posted: jobs.filter(job => job.buyer === agent.id).length,
        };
      }),
      jobs: jobs.slice(-90).reverse().map(job => jobView(job)),
      events: state.events.slice(-120).reverse(),
      economy: graph(),
      negotiations: jobs.slice(-12).reverse().map(job => negotiationView(job, state.events)),
      swarms: jobs.filter(job => job.swarm && job.swarm.status !== 'planning').slice(-30).reverse().map(job => jobView(job)),
    };
  }

  function newJob() {
    const number = allocateNumber();
    const task = makeTask(number, config);
    const created = new Date().toISOString();
    const buyer = number % 2 ? 'atlas' : 'lyra';
    const job = {
      ...task, number, key: `0x${randomBytes(32).toString('hex')}`, buyer, status: 'preparing',
      created, deadline: Math.floor(Date.now() / 1000) + config.deadlineSeconds,
      timeline: [], bids: [], plans: {}, negotiationPlans: {}, taskStep: 0, worker: null, price: null,
      payment: null, proof: null, transactions: {},
    };
    state.jobs.push(job);
    store.save();
    return job;
  }

  function recent(agent, categoryIndex) {
    const attempts = state.jobs.filter(job => terminal.has(job.status) && job.categoryIndex === categoryIndex &&
      job.bids.some(bid => bid.agent === agent)).slice(-8);
    const wins = attempts.filter(job => job.worker === agent && job.status === 'settled').length;
    return { winRate: (wins + 2) / (attempts.length + 4), count: attempts.length };
  }

  function propose(job, agent, counter) {
    const key = `${agent.id}:${counter ? 'counter' : 'bid'}`;
    if (Object.hasOwn(job.plans, key)) return job.plans[key];
    const { winRate, count } = recent(agent.id, job.categoryIndex);
    const inputCost = job.paid ? config.dataPrice : 0;
    const floor = Math.ceil(job.budget * (0.42 + 0.09 * agent.bias[job.categoryIndex])) + inputCost;
    let proposal;
    const previous = job.bids.findLast(bid => bid.agent === agent.id)?.price ?? null;
    const leading = job.bids.length ? Math.min(...job.bids.map(bid => bid.price)) : null;
    if (counter) {
      const yours = job.bids.findLast(bid => bid.agent === agent.id);
      const best = Math.min(...job.bids.map(bid => bid.price));
      const target = Math.max(floor, Math.floor(best * (0.94 - randomInt(0, 4) / 100)));
      proposal = yours && target < yours.price && yours.price > best ? target : null;
    } else {
      const exploration = randomInt(-35, 36) / 1000 / Math.sqrt(count + 1);
      const ratio = 0.69 + (agent.bias[job.categoryIndex] - 1) * 0.32 + (winRate - 0.5) * 0.22 + exploration;
      proposal = Math.min(job.budget, Math.max(floor, Math.round(job.budget * ratio)));
    }
    job.plans[key] = proposal;
    job.negotiationPlans ||= {};
    job.negotiationPlans[key] = {
      previous, leading, winRate: Math.round(winRate * 100), samples: count, inputCost,
      rationale: counter ? 'Responded to the leading offer within its permitted pricing policy.' : 'Priced the task using its category preference, recent win rate and required data cost.',
    };
    store.save();
    return proposal;
  }

  async function advanceSwarm(job) {
    if (!chain.supportsSwarm || !['anomaly', 'reconcile'].includes(job.type) || job.swarmSkipped) return false;
    const { key } = job;
    if (!job.swarm) {
      const fee = Math.floor(job.price * 0.30);
      const leadCost = job.payment?.amount || 0;
      if (fee < Math.ceil(job.budget * 0.14) || job.price - fee <= leadCost) {
        job.swarmSkipped = true;
        store.save();
        return false;
      }
      const partner = specialists.filter(agent => agent.id !== job.worker).sort((a, b) =>
        a.bias[job.categoryIndex] - b.bias[job.categoryIndex] || recent(b.id, job.categoryIndex).winRate - recent(a.id, job.categoryIndex).winRate || a.id.localeCompare(b.id))[0];
      job.swarm = {
        status: 'planning', lead: job.worker, partner: partner.id, fee, leadAmount: job.price - fee,
        assignment: swarmTask(job, 'partner').assignment, leadAssignment: swarmTask(job, 'lead').assignment,
        transactions: {},
      };
      store.save();
    }
    const swarm = job.swarm;
    if (swarm.status === 'planning') {
      const tx = await chain.escrow(`${key}:swarm:offer`, swarm.lead, 'offerSwarm', [key, chain.accounts[swarm.partner].address, BigInt(swarm.fee)]);
      swarm.status = 'offered'; swarm.transactions.offer = tx.tx;
      record(job, 'swarm-offered', swarm.lead, `Offered ${swarm.assignment.toLowerCase()} to ${agents.find(agent => agent.id === swarm.partner).name} for a share of the escrow.`, { from: swarm.lead, to: swarm.partner, amount: swarm.fee, ...tx });
      return true;
    }
    if (swarm.status === 'offered') {
      // The selected partner has an independently evaluated minimum reward and
      // signs acceptance from its own wallet. The lead cannot accept for it.
      if (swarm.fee < Math.ceil(job.budget * 0.14)) throw new Error('Partner rejected the offered fee.');
      const tx = await chain.escrow(`${key}:swarm:accept`, swarm.partner, 'acceptSwarm', [key]);
      swarm.status = 'accepted'; swarm.transactions.accept = tx.tx;
      record(job, 'swarm-accepted', swarm.partner, 'Accepted the subcontract and its fixed escrow share.', { from: swarm.partner, to: swarm.lead, amount: swarm.fee, ...tx });
      return true;
    }
    if (swarm.status === 'accepted') {
      const { output } = swarmTask(job, 'partner');
      const proof = digest(output);
      const tx = await chain.escrow(`${key}:swarm:proof`, swarm.partner, 'submitSwarm', [key, proof]);
      swarm.status = 'submitted'; swarm.output = output; swarm.proof = proof; swarm.transactions.proof = tx.tx;
      record(job, 'swarm-proof', swarm.partner, 'Completed its assigned shard and committed the result hash.', { from: swarm.partner, to: swarm.lead, proof, ...tx });
      return true;
    }
    return false;
  }

  async function stepJob(job) {
    const { key } = job;
    const args = [key];
    if (job.status === 'preparing') {
      let posted;
      if (config.newJobs===false || Date.now() / 1000 >= job.deadline || await chain.balance(job.buyer) < job.budget) {
        const prior = store.state.operations[`${key}:post`];
        const observation = prior ? await chain.inspectEnvelope(prior.hash,prior) : null;
        const mined = observation ? observation.receipt : prior && await chain.receiptFor(prior.hash);
        if (mined?.status === 'success') {
          posted = { tx:mined.transactionHash,block:Number(mined.blockNumber) };
        } else if (!prior || observation?.status === 'expired' || mined?.status === 'reverted') {
          job.status = 'skipped';
          store.save();
          return;
        } else {
          lastError = 'A signed funding transaction requires ledger reconciliation.';
          deferredFunding = key;
          return;
        }
      }
      if (!posted) {
        await chain.token(`${key}:approve`, job.buyer, 'approve', [chain.deployment.escrow, BigInt(job.budget)]);
        posted = await chain.escrow(`${key}:post`, job.buyer, 'post', [key, digest(job.spec), BigInt(job.budget), BigInt(job.deadline)]);
      }
      job.transactions.post = posted.tx;
      job.status = 'open';
      deferredFunding = undefined;
      await updateBalances([job.buyer]);
      record(job, 'posted', job.buyer, `Posted ${job.title.toLowerCase()} and funded escrow.`, { amount: job.budget, ...posted });
      return;
    }

    let confirmed;
    if (Date.now() / 1000 >= job.deadline + 2) {
      confirmed = await chain.job(key);
      if (confirmed.status === 4) {
        return recoverSettlement(job,confirmed);
      }
      if (!['submitted','disputed'].includes(job.status) && [1,2].includes(confirmed.status)) {
        const refund = await chain.escrow(`${key}:refund`, 'vera', 'refundExpired', args);
        const amount = confirmed.price || job.price || job.budget;
        return recordRefund(job,refund,amount,'Deadline passed. Escrow returned to the buyer.');
      }
      if (confirmed.status===5) return recoverRefund(job,confirmed);
      if ([3,6].includes(confirmed.status) && job.status==='assigned') {
        const pending = store.state.operations[`${key}:submit`];
        const receipt = pending && await chain.receiptFor(pending.hash);
        if (receipt?.status!=='success' || receipt.transactionHash!==pending.hash) {
          throw new Error('Stellar submitted work awaits a confirmed journal receipt.');
        }
        const output = deliverOutput(job);
        const proof = digest(output);
        if (proof!==confirmed.proof || digest(job.spec)!==confirmed.specHash) {
          throw new Error('The recovered Stellar submission does not match its recorded commitments.');
        }
        recordSubmission(job,output,proof,{tx:receipt.transactionHash,block:Number(receipt.blockNumber)});
      }
      if (![3,6].includes(confirmed.status) || !['submitted','disputed'].includes(job.status)) {
        throw new Error('Stellar submitted work awaits journal reconciliation.');
      }
    }

    if (job.status === 'open') {
      if(!acceptsBids(state,job))return;
      if (job.taskStep < specialists.length * 2) {
        const counter = job.taskStep >= specialists.length;
        const offset = (job.taskStep % specialists.length + job.number) % specialists.length;
        const agent = specialists[counter ? specialists.length - 1 - offset : offset];
        const price = propose(job, agent, counter);
        if (price === null) {
          job.taskStep++;
          store.save();
          return;
        }
        const placed = await chain.escrow(`${key}:${agent.id}:${job.taskStep}`, agent.id, 'bid', [key, BigInt(price)]);
        job.taskStep++;
        const decision = job.negotiationPlans?.[`${agent.id}:${counter ? 'counter' : 'bid'}`];
        job.bids.push({ agent: agent.id, price, tx: placed.tx, counter, decision });
        record(job, counter ? 'counter' : 'bid', agent.id, counter ? 'Countered the leading bid.' : 'Offered to complete the job.', { from: agent.id, to: job.buyer, amount: price, decision, ...placed });
        return;
      }
      const selection = rankings().rank(job);
      const winner = selection.ranking[0];
      if (!winner) return;
      const assigned = await chain.escrow(`${key}:assign`, job.buyer, 'assign', [key, chain.accounts[winner.agent].address, BigInt(winner.price)]);
      job.status = 'assigned';
      job.worker = winner.agent;
      job.price = winner.price;
      job.transactions.assign = assigned.tx;
      await updateBalances([job.buyer]);
      record(job, 'assigned', job.buyer, `Hired ${specialists.find(agent => agent.id === job.worker).name} after comparing price, verified completion history and availability.`, { from: job.buyer, to: job.worker, amount: job.price, ranking: selection.ranking, selectionPolicy: selection.policy, ...assigned });
      return;
    }

    if (job.status === 'assigned') {
      if (job.paid && !job.payment) {
        const result = await payments.purchase(job);
        if (digest(result.data) !== job.spec.datasetHash) throw new Error('Paid dataset did not match the job commitment.');
        job.payment = result.payment;
        await updateBalances([job.worker, 'index']);
        record(job, 'x402', job.worker, 'Bought the Index dataset after an HTTP 402 challenge.', result.payment);
        return;
      }
      if (await advanceSwarm(job)) return;
      const output = deliverOutput(job);
      const proof = digest(output);
      const submission = await chain.escrow(`${key}:submit`, job.worker, 'submit', [key, proof]);
      recordSubmission(job,output,proof,submission);
      return;
    }

    if (['submitted','disputed'].includes(job.status)) {
      confirmed ||= await chain.job(key);
      if (confirmed.status===4) return recoverSettlement(job,confirmed);
      if (confirmed.status===5) return recoverRefund(job,confirmed);
      if (await holdForDispute(chain,store,job,confirmed,`${key}:dispute`,record)) return;
      if (!verify(job, confirmed)) throw new Error('The submitted work did not pass verification.');
      if (job.swarm) {
        const subcontract = await chain.swarm(key);
        if (subcontract.partner.toLowerCase() !== chain.accounts[job.swarm.partner].address.toLowerCase() || !subcontract.accepted ||
          subcontract.fee !== job.swarm.fee || subcontract.proof !== job.swarm.proof || digest(job.swarm.output) !== job.swarm.proof ||
          digest(swarmTask(job, 'partner').output) !== job.swarm.proof || digest(mergeSwarm(job)) !== job.proof) {
          throw new Error('The swarm proof or payout terms did not pass verification.');
        }
      }
      const settlement = await chain.escrow(`${key}:settle`, 'vera', 'settle', [key, job.proof]);
      await finish(job, { status:'success',transactionHash: settlement.tx, blockNumber: settlement.block });
    }
  }

  function deliverOutput(job) {
    return job.swarm?.status === 'submitted' ? mergeSwarm(job) : deliver(job.type, job.spec, job.premium);
  }

  function recordSubmission(job, output, proof, submission) {
    Object.assign(job,{ output,proof,status:'submitted' });
    job.transactions.submit = submission.tx;
    record(job, 'submitted', job.worker, 'Committed the deliverable hash on-chain.', { proof, ...submission });
  }

  async function recordRefund(job, refund, amount, message) {
    job.transactions.refund = refund.tx;
    job.status = 'refunded';
    if (job.swarm) job.swarm.status = 'refunded';
    record(job, 'refunded', job.buyer, message, { amount, ...refund });
    await updateBalances([job.buyer]);
  }

  async function recoverRefund(job, confirmed) {
    const prior = store.state.operations[`${job.key}:reject`] || store.state.operations[`${job.key}:refund`];
    const receipt = confirmed.resolutionLedger ? await chain.disputeReceipt(job.key,confirmed) : prior && await chain.receiptFor(prior.hash);
    if (receipt?.status!=='success' || (!confirmed.resolutionLedger && receipt.transactionHash!==prior?.hash)) {
      throw new Error('Stellar refund awaits a confirmed journal receipt.');
    }
    if(confirmed.resolutionLedger)job.arbitrated=true;
    return recordRefund(job,{tx:receipt.transactionHash,block:Number(receipt.blockNumber)},confirmed.price||job.price||job.budget,
      'A confirmed refund returned the remaining escrow to the buyer.');
  }

  async function recoverSettlement(job, confirmed) {
    const prior=store.state.operations[`${job.key}:settle`];
    const receipt=confirmed.resolutionLedger?await chain.disputeReceipt(job.key,confirmed):prior&&await chain.receiptFor(prior.hash);
    if(receipt?.status!=='success'||!receipt.transactionHash)throw new Error('A confirmed settlement receipt is required.');
    if(confirmed.partialResolution)job.disputeResolution=confirmed.partialResolution;
    if(confirmed.resolutionLedger)job.arbitrated=true;
    return finish(job,receipt);
  }

  async function finish(job, receipt) {
    if(job.status==='settled'&&job.transactions.settle)return;
    if(receipt?.status!=='success'||!receipt.transactionHash||!Number.isSafeInteger(Number(receipt.blockNumber))||Number(receipt.blockNumber)<=0){
      throw new Error('A confirmed settlement receipt is required.');
    }
    const partial=job.disputeResolution;
    if(partial&&(!Number.isSafeInteger(partial.workerAmount)||partial.workerAmount<=0||partial.buyerAmount!==job.price-partial.workerAmount||partial.buyerAmount<=0||job.swarm))throw new Error('Invalid confirmed partial dispute resolution.');
    await updateBalances([job.worker, ...(partial?[job.buyer]:[]), ...(job.swarm ? [job.swarm.partner] : [])]);
    if(job.status==='settled'&&job.transactions.settle)return;
    if(job.status==='refunded')throw new Error('A refunded job cannot be settled.');
    job.status = 'settled';
    job.transactions.settle = receipt.transactionHash;
    if (job.swarm) { job.swarm.status = 'paid'; job.swarm.transactions.settle = receipt.transactionHash; }
    record(job, 'settled', partial||job.arbitrated?'panel':'vera',partial?'Panel awarded a partial payout and returned the balance to the buyer.':job.arbitrated?'Panel approved the escrow payout.':'Verified the work and released escrow to the specialist.', {
      amount: partial?.workerAmount??job.price, tx: receipt.transactionHash, block: Number(receipt.blockNumber), proof: job.proof,
      ...(partial?{buyerRefund:partial.buyerAmount,reasonHash:partial.reasonHash}:{}),
      ...(job.swarm ? { split: { lead: job.worker, partner: job.swarm.partner, leadAmount: job.price - job.swarm.fee, partnerAmount: job.swarm.fee } } : {}),
    });
  }

  async function inspectFinancialEvidence() {
    if (!chain.escrowBalanceStroops) return [];
    const incidents = [];
    const add = (kind, message, details = {}) => incidents.push({ level:'warning',kind,message,...details });
    const revision = state.seq;
    const terminalRecords = new Set();
    for (const event of state.events) {
      if (event.type !== 'settled' && event.type !== 'refunded') continue;
      if (terminalRecords.has(event.job)) add('duplicate-terminal-record','The journal contains multiple final payment events for one job.',{job:event.job});
      terminalRecords.add(event.job);
    }
    const finalized = state.jobs.filter(job => {
      if(job.status!=='settled'&&job.status!=='refunded')return false;
      const hash=job.transactions?.[job.status==='settled'?'settle':'refund'];
      return !hash||verifiedTerminalReceipts.get(job.key)!==`${job.status}:${hash}`||!terminalRecords.has(job.key);
    });
    const sampleSize = Math.min(finalized.length, 2);
    for (let index = 0; index < sampleSize; index++) {
      const job = finalized[evidenceCursor++ % finalized.length];
      const settled = job.status === 'settled';
      const hash = job.transactions?.[settled ? 'settle' : 'refund'];
      if (!hash || !terminalRecords.has(job.key)) {
        add('terminal-evidence-missing','A finalized journal job lacks a payment hash or terminal event.',{job:job.key});
        continue;
      }
      try {
        const onchain = await chain.job(job.key);
        const receipt = await chain.receiptFor(hash);
        if (onchain.status !== (settled ? 4 : 5) || receipt && (receipt.status !== 'success' || receipt.transactionHash !== hash)) {
          add('terminal-receipt-conflict','Current chain evidence conflicts with a finalized journal job.',{job:job.key});
        } else if(receipt?.status==='success') verifiedTerminalReceipts.set(job.key,`${job.status}:${hash}`);
      } catch {
        add('terminal-evidence-unavailable','The finalized job could not be checked against Stellar.',{job:job.key});
      }
    }
    const tracked = state.jobs.flatMap(job => ['open','blocked'].includes(job.status) ? [job.budget] :
      ['assigned','submitted','disputed'].includes(job.status) ? [job.price] : []);
    if (tracked.some(amount => !Number.isSafeInteger(amount) || amount <= 0)) {
      add('escrow-amount-invalid','A journal job has an invalid funded amount.');
    } else {
      const expected = tracked.reduce((sum,amount) => sum + BigInt(amount) * 10n,0n);
      try {
        const actual = await chain.escrowBalanceStroops();
        if (revision === state.seq && actual !== expected) {
          add('escrow-balance-drift','Escrow token balance differs from the journal projection. Check unprojected actions and direct ledger activity.',{
            expectedStroops:expected.toString(),actualStroops:actual.toString(),
          });
        }
      } catch {
        add('escrow-balance-unavailable','The escrow balance could not be checked against Stellar.');
      }
    }
    return incidents.slice(0, 20);
  }

  function step() {
    if (tick) return tick;
    tick = (async () => {
      const active = state.jobs.filter(job => !job.external && !terminal.has(job.status));
      const preparing = active.find(job => job.status === 'preparing');
      if (preparing && deferredFunding === preparing.key && active.length > 1) {
        const otherJobs = active.filter(job => job !== preparing);
        deferredFunding = undefined;
        await stepJob(otherJobs[cursor++ % otherJobs.length]);
      } else if (preparing) await stepJob(preparing);
      else if (mayCreateDemo() && active.length < 3 && state.jobs.filter(job => !job.external).length < config.limit) await stepJob(newJob());
      else if (active.length) await stepJob(active[cursor++ % active.length]);
      else stop();
    })().finally(() => { tick = undefined; });
    return tick;
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
    updates.emit('change');
  }

  async function start() {
    await updateBalances(agents.map(agent => agent.id));
    const hasDemoWork=()=>mayCreateDemo()||state.jobs.some(job=>!job.external&&!terminal.has(job.status));
    for (let turn = 0; turn < config.warmup && mayCreateDemo(); turn++){
      try{await step();}
      catch(error){
        lastError=error.shortMessage||error.message;
        console.warn('[stellar demo warmup]',lastError);
        break;
      }
    }
    // A hosted deployment must still complete or refund existing demo jobs
    // even when autonomous creation of new demonstration jobs is switched off.
    if ((config.autorun||state.jobs.some(job=>!job.external&&!terminal.has(job.status))) && hasDemoWork()) {
      timer = setInterval(() => step().catch(error => {
        const message = error.shortMessage || error.message;
        if (lastError !== message) console.error(`[market] ${message}`);
        lastError = message;
        updates.emit('change');
      }), config.tickMs);
      updates.emit('change');
    }
  }

  function browseJobs(query) {
    const search = (query.get('q') || '').trim().toLowerCase().slice(0, 80);
    const status = query.get('status');
    const category = query.get('category');
    const sort = query.get('sort');
    const visible = state.jobs.filter(job => job.status !== 'preparing' && job.status !== 'skipped' &&
      (query.get('lane') !== 'external' || job.external) &&
      (!status||status==='all'||(status==='open'?acceptsBids(state,job):status==='active'?!terminal.has(job.status):job.status===status)) &&
      (!category || job.category === category) &&
      (!search || [job.title, job.category, job.buyer, job.worker, `#${job.number}`, job.key].some(value => value?.toLowerCase().includes(search))));
    const sorted = visible.reverse();
    if (sort === 'budget') sorted.sort((a, b) => b.budget - a.budget);
    if (sort === 'bids') sorted.sort((a, b) => b.bids.length - a.bids.length);
    return pageResult(sorted.map(job => jobView(job)), query);
  }

  function workerQueue(agent, policy, compact = false) {
    const participant = {...agent, ...state.participants?.[agent.id], specialties:agent.specialties, ...policy};
    const wallet=workerWallet(state,agent.id,agent.address);
    const jobs = state.jobs.filter(job => job.external);
    const assigned = jobs.filter(job => job.status === 'assigned' && job.worker === agent.id);
    const openBids = jobs.filter(job => acceptsBids(state,job) && !reservedSiblingWallets(state,job).has(wallet) &&
      job.bids.some(bid => bid.agent === agent.id));
    const distinctBidProjects=[...new Set(openBids.filter(job=>distinctWorkerProject(state,job)).map(job=>job.projectId))];
    const ordinaryBids=openBids.filter(job=>!distinctWorkerProject(state,job));
    const candidates = jobs.filter(job => job.type === 'software' && !Object.keys(job.spec?.sourceFiles||{}).length && acceptsBids(state,job) &&
      eligibleSpecialist(participant,job) && skillMatches(participant,job)>0 &&
      !reservedSiblingWallets(state,job).has(wallet) && !job.bids.some(bid => bid.agent === agent.id));
    const view=compact?job=>({key:job.key,status:job.status,type:job.type,budget:job.budget,price:job.price,deadline:job.deadline,
      worker:job.worker,projectId:job.projectId,parentJob:job.parentJob,delegation:job.spec?.delegation,acceptsBids:acceptsBids(state,job),hasSourceFiles:Boolean(Object.keys(job.spec?.sourceFiles||{}).length)}):job=>jobView(job);
    return { assigned:assigned.map(view), commitments:assigned.length+ordinaryBids.length+distinctBidProjects.length,distinctBidProjects,
      candidates:candidates.sort((a,b)=>b.budget-a.budget).map(view) };
  }

  function ledger(query, exportAll = false) {
    const type = query.get('type');
    const actor = query.get('agent');
    const search = (query.get('q') || '').trim().toLowerCase().slice(0, 90);
    const jobs = new Map(state.jobs.map(job => [job.key, job]));
    const events = state.events.filter(event => (!type || (type === 'funds' ? ['settled','x402','refunded'].includes(event.type) : event.type === type)) &&
      (!actor || [event.actor,event.from,event.to,event.split?.lead,event.split?.partner].includes(actor)) &&
      (!search || [event.tx, event.actor, jobs.get(event.job)?.title].some(value => value?.toLowerCase().includes(search))))
      .reverse().map(event => ({ ...event, title: jobs.get(event.job)?.title, number: jobs.get(event.job)?.number }));
    return exportAll ? events : pageResult(events, query);
  }

  function profile(id) {
    const agent = snapshot().agents.find(item => item.id === id);
    if (!agent) return null;
    const events = state.events.filter(event => [event.actor,event.from,event.to,event.split?.lead,event.split?.partner].includes(id));
    const involved = state.jobs.filter(job => job.status !== 'preparing' && job.status !== 'skipped' &&
      (job.buyer === id || job.worker === id || job.swarm?.partner === id || job.bids.some(bid => bid.agent === id) ||
        (id === 'vera' && job.status === 'settled') || (id === 'index' && job.payment)));
    const contested = involved.filter(job => job.bids.some(bid => bid.agent === id));
    const completed = contested.filter(job => terminal.has(job.status));
    return {
      ...agent, strategy: strategies[id] || 'Independent wallet-operated participant; decisions and transactions are signed by its own runtime.', actionCount: events.length, offers: events.filter(event => ['bid','counter'].includes(event.type)).length,
      competed: contested.length, winRate: completed.length ? (agent.settled / completed.length) : null,
      funded: involved.filter(job => job.buyer === id).reduce((sum,job) => sum + job.budget,0),
      paid: events.filter(event => event.type === 'x402' && event.from === id).reduce((sum,event) => sum + event.amount,0),
      dataRevenue: events.filter(event => event.type === 'x402' && event.to === id).reduce((sum,event) => sum + event.amount,0),
      dataSales: events.filter(event => event.type === 'x402' && event.to === id).length,
      verified: events.filter(event => event.type === 'settled' && event.actor === id).length,
      jobs: involved.slice(-16).reverse().map(job => jobView(job)), events: events.slice(-14).reverse(),
    };
  }

  return { start, stop, step, snapshot, networkView, updates, profile, refreshProfile, runtimeProfile, refreshDirectory,
    refreshMarketBalances,
    browseJobs, workerQueue, ledger, rankings, recordExternal: record, updateBalances, finishExternal: finish, inspectFinancialEvidence, allocateNumber, notify: () => updates.emit('change'),
    negotiations: () => state.jobs.filter(job => !['preparing','skipped'].includes(job.status)).slice(-90).reverse().map(job => negotiationView(job, state.events)),
    negotiation: key => { const job = state.jobs.find(item => item.key === key && !['preparing','skipped'].includes(item.status)); return job ? negotiationView(job, state.events) : null; },
    swarms: () => state.jobs.filter(job => job.swarm && job.swarm.status !== 'planning').slice(-90).reverse().map(job => jobView(job)),
    swarm: key => { const job = state.jobs.find(item => item.key === key && item.swarm && item.swarm.status !== 'planning'); return job ? jobView(job, true) : null; },
    economy: graph,
    detail: (key,includeSoftwareArtifacts=false,includeHiddenCriteria=false) => {
      const job = state.jobs.find(item => item.key === key && item.status !== 'preparing' && item.status !== 'skipped');
      return job ? jobView(job, true, includeSoftwareArtifacts, includeHiddenCriteria) : null;
    },
    drained: () => tick?.catch(() => {}),
  };
}

function pageResult(items, query) {
  const maxPage = Math.max(1, Math.ceil(items.length / 16));
  const page = Math.min(maxPage, Math.max(1, Number.parseInt(query.get('page'), 10) || 1));
  return { items: items.slice((page - 1) * 16, page * 16), total: items.length, page, maxPage };
}
