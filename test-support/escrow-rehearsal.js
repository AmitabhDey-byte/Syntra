import { createHash } from 'node:crypto';

const key = label => '0x' + createHash('sha256').update(label).digest('hex');

// Deterministic, interleaved financial histories with independently computed
// expected accounting totals. No chain RPC or wallet is needed.
export function rehearsalJournal(count) {
  if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new Error('Choose 1–10000 standalone jobs.');
  const state = { protocol: 1, seq: 0, deployment: { trustVersion: 2 }, jobs: [], events: [], projects: {} };
  const expected = { funded: 0n, buyerChange: 0n, workerPaid: 0n, buyerRefunded: 0n, held: 0n };
  const record = (job, type, detail = {}, tx = key(type + ':' + job.key)) => {
    state.events.push({ id: ++state.seq, job: job.key, type, tx, ...detail });
    return tx;
  };
  const plans = [];
  for (let i = 0; i < count; i++) {
    const budget = 10_000 + (i % 97) * 13;
    const price = budget - 97;
    const job = { key: key('job:' + i), buyer: 'buyer-' + i % 13, status: 'open', budget, price: null, worker: null, proof: null, transactions: {} };
    state.jobs.push(job);
    job.transactions.post = record(job, 'posted', { actor: job.buyer, amount: budget });
    expected.funded += BigInt(budget);
    plans.push({ job, outcome: i % 6, price });
  }
  // One transaction funds multiple blocked children; activation is not funding.
  const project = { key: key('project'), buyer: 'project-buyer', budget: 40_000, children: [], status: 'funded', fundingTransaction: key('project-fund') };
  state.projects[project.key] = project;
  for (let i = 0; i < 2; i++) {
    const job = { key: key('child:' + i), buyer: project.buyer, budget: 20_000, status: 'blocked', price: null, worker: null,
      proof: null, projectId: project.key, transactions: { fund: project.fundingTransaction } };
    project.children.push(job.key);
    state.jobs.push(job);
    record(job, 'milestone-funded', { actor: job.buyer, amount: job.budget, project: project.key }, project.fundingTransaction);
    expected.funded += BigInt(job.budget);
    if (i === 0) {
      job.transactions.post = record(job, 'posted', { actor: job.buyer, amount: 0, allocatedBudget: job.budget, project: project.key });
      job.status = 'open';
      plans.push({ job, outcome: 0, price: 18_000 });
    } else {
      plans.push({ job, outcome: 1, price: 18_000 });
    }
  }
  for (const { job, outcome, price } of plans) {
    if (outcome === 1) continue; // Open or blocked, later refunded in full.
    job.worker = 'worker-' + job.key.slice(2, 10);
    job.price = price;
    job.status = 'assigned';
    job.transactions.assign = record(job, 'assigned', { actor: job.buyer, to: job.worker, amount: price });
    expected.buyerChange += BigInt(job.budget - price);
  }
  for (const { job, outcome } of plans) {
    if (outcome === 1 || outcome === 2) continue;
    job.proof = key('proof:' + job.key);
    job.status = 'submitted';
    job.transactions.submit = record(job, 'submitted', { actor: job.worker, proof: job.proof });
    if (outcome >= 4) {
      job.status = 'disputed';
      record(job, 'disputed', { actor: 'panel', proof: job.proof });
    }
  }
  for (const { job, outcome } of plans) {
    if (outcome === 5) { // A disputed escrow remains funded.
      expected.held += BigInt(job.price);
      continue;
    }
    if (outcome === 1 || outcome === 2) {
      const amount = job.price ?? job.budget;
      job.transactions.refund = record(job, 'refunded', { actor: 'vera', amount });
      job.status = 'refunded';
      expected.buyerRefunded += BigInt(amount);
      continue;
    }
    const details = { actor: 'vera', amount: job.price, proof: job.proof };
    if (outcome === 3) {
      const fee = Math.floor(job.price / 3);
      job.swarm = { partner: 'partner', lead: job.worker, fee, status: 'paid' };
      details.split = { lead: job.worker, partner: job.swarm.partner, leadAmount: job.price - fee, partnerAmount: fee };
    }
    if (outcome === 4) {
      const amount = Math.floor(job.price / 2);
      job.arbitrated = true;
      job.disputeResolution = { workerAmount: amount, buyerAmount: job.price - amount };
      Object.assign(details, { actor: 'panel', amount, buyerRefund: job.price - amount });
      expected.buyerRefunded += BigInt(details.buyerRefund);
    }
    job.transactions.settle = record(job, 'settled', details);
    job.status = 'settled';
    expected.workerPaid += BigInt(details.amount);
  }
  return { state, expected: Object.fromEntries(Object.entries(expected).map(([name, amount]) => [name, amount.toString()])) };
}

export function replayFaults(state) {
  const eventIndex = type => state.events.findIndex(event => event.type === type);
  const changed = mutate => { const copy = structuredClone(state); mutate(copy); return copy; };
  return {
    missingDeposit: changed(copy => { copy.events.splice(eventIndex('posted'), 1); }),
    excessiveAward: changed(copy => { copy.events[eventIndex('assigned')].amount = 9_000_000; }),
    duplicatePayout: changed(copy => {
      copy.events.push({ ...copy.events[eventIndex('settled')], id: ++copy.seq });
    }),
    overRefund: changed(copy => { copy.events[eventIndex('refunded')].amount++; }),
    proofSubstitution: changed(copy => { copy.events[eventIndex('settled')].proof = key('different proof'); }),
    wrongSplitRecipient: changed(copy => { copy.events.find(event => event.split).split.partner = 'impostor'; }),
    splitShortfall: changed(copy => { copy.events.find(event => event.split).split.leadAmount--; }),
    partialAwardShortfall: changed(copy => { copy.events.find(event => event.buyerRefund).buyerRefund--; }),
    changedMilestoneAllocation: changed(copy => { copy.events[eventIndex('milestone-funded')].amount++; }),
    checkpointDrift: changed(copy => { copy.jobs.find(job => job.status === 'disputed').price++; }),
    prematureRefund: changed(copy => {
      const job = copy.jobs.find(job => job.status === 'disputed');
      const tx = key('invalid unilateral refund');
      copy.events.push({ id: ++copy.seq, type: 'refunded', job: job.key, actor: 'vera', tx, amount: job.price });
      job.status = 'refunded';
      job.transactions.refund = tx;
    }),
  };
}

// Reconstruct the four confirmed lifecycle transitions from the public
// Trust V2 proof manifest; the receipt hashes are from real Testnet.
export function recordedJobJournal(proof) {
  const worker = proof.worker || proof.workerAgentId || proof.verificationReport.report.workerAgentId;
  const buyer = 'recorded-buyer';
  const job = { key: proof.job, buyer, worker, budget: proof.budget, price: proof.price, proof: proof.proof,
    status: 'settled', transactions: proof.transactions };
  const events = [
    { type: 'posted', tx: proof.transactions.post, actor: buyer, amount: proof.budget },
    { type: 'assigned', tx: proof.transactions.assign, actor: buyer, to: worker, amount: proof.price },
    { type: 'submitted', tx: proof.transactions.submit, actor: worker, proof: proof.proof },
    { type: 'settled', tx: proof.transactions.settle, actor: 'vera', amount: proof.price, proof: proof.proof },
  ].map((event, index) => ({ ...event, id: index + 1, job: job.key }));
  return { protocol: 1, seq: events.length, deployment: { trustVersion: 2 }, jobs: [job], events };
}
