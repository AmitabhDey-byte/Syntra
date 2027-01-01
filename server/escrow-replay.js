const hash = /^0x[0-9a-f]{64}$/;
const transitions = new Set(['milestone-funded', 'posted', 'assigned', 'submitted', 'disputed', 'settled', 'refunded']);
const money = value => Number.isSafeInteger(value) && value >= 0;
const terminal = new Set(['settled', 'refunded']);
const heldStatuses = new Set(['open', 'blocked', 'assigned', 'submitted', 'disputed']);

/**
 * Independently reconstruct escrow liabilities from the confirmed market journal.
 * All journal amounts are six-decimal USDC units, rather than Stellar stroops.
 * A healthy replay establishes internal consistency, not receipt authenticity.
 * The separate Stellar evidence audit verifies live balances and receipts.
 */
export function replayEscrowJournal(journal) {
  if (!Array.isArray(journal.jobs) || !Array.isArray(journal.events)) throw new Error('A market journal with jobs and events is required.');
  const jobs = new Map();
  const checkpoint = new Map(journal.jobs.map(job => [job.key, job]));
  const transactions = new Map();
  const projects = new Map();
  const totals = { funded: 0n, buyerChange: 0n, workerPaid: 0n, buyerRefunded: 0n };
  const incidents = [];
  let incidentCount = 0, previousId = 0, processed = 0;
  const flag = (kind, job, message) => {
    incidentCount++;
    if (incidents.length < 20) incidents.push({ level: 'warning', kind, ...(job ? { job } : {}), message });
  };
  const reject = (event, message) => flag('escrow-replay-transition', event.job, message);
  const add = (field, value) => { totals[field] += BigInt(value); };

  for (const event of journal.events) {
    if (!transitions.has(event.type)) continue;
    processed++;
    if (!Number.isSafeInteger(event.id) || event.id <= previousId) {
      reject(event, 'Confirmed financial events must have increasing journal sequence IDs.');
      continue;
    }
    previousId = event.id;
    // The journal can observe an already-disputed job from an RPC state read
    // before the exact dispute transaction is available. It moves no funds.
    const observedDispute = event.type === 'disputed' && !event.tx;
    if (!hash.test(event.job ?? '') || !observedDispute && !hash.test(event.tx ?? '')) {
      reject(event, 'Financial event lacks its job or confirmed transaction hash.');
      continue;
    }
    const sharedFunding = event.type === 'milestone-funded' && hash.test(event.project ?? '');
    // A project funding transaction is recorded once for each allocated milestone.
    // A dispute vote may also be the same transaction that resolves that one job.
    const scope = sharedFunding ? event.project : event.job;
    const previous = transactions.get(event.tx);
    if (previous && !(sharedFunding && previous.type === 'milestone-funded' && previous.scope === scope) &&
        !(previous.type === 'disputed' && terminal.has(event.type) && previous.scope === scope)) {
      flag('escrow-replay-duplicate-receipt', event.job, 'A transaction is reused for distinct financial transitions.');
      continue;
    }
    const entry = jobs.get(event.job);

    if (event.type === 'milestone-funded' || event.type === 'posted' && !entry) {
      if (entry || !money(event.amount) || event.amount === 0 || !event.actor ||
          (event.type === 'milestone-funded' && !sharedFunding)) {
        reject(event, 'Initial funding must occur once with a positive allocation.');
        continue;
      }
      const blocked = event.type === 'milestone-funded';
      const project = blocked && projects.get(scope);
      if (project && (project.tx !== event.tx || project.buyer !== event.actor)) {
        reject(event, 'Milestones in one project must share their funding transaction and buyer.');
        continue;
      }
      jobs.set(event.job, { status: blocked ? 'blocked' : 'open', buyer: event.actor, budget: event.amount,
        held: event.amount, project: blocked ? scope : null, ...(blocked ? { fund: event.tx } : { post: event.tx }) });
      add('funded', event.amount);
      if (blocked) {
        const group = project || { tx: event.tx, buyer: event.actor, total: 0n, jobs: new Set() };
        group.total += BigInt(event.amount);
        group.jobs.add(event.job);
        projects.set(scope, group);
      }
    } else if (!entry || terminal.has(entry.status)) {
      reject(event, 'The job has no funding history or is already finalized.');
      continue;
    } else if (event.type === 'posted') {
      if (entry.status !== 'blocked' || event.amount !== 0 || event.allocatedBudget !== entry.budget ||
          event.project !== entry.project || event.actor !== entry.buyer) {
        reject(event, 'Opening a funded milestone cannot add another deposit.');
        continue;
      }
      Object.assign(entry, { status: 'open', post: event.tx });
    } else if (event.type === 'assigned') {
      if (entry.status !== 'open' || event.actor !== entry.buyer || !event.to || event.to === entry.buyer ||
          !money(event.amount) || event.amount === 0 || event.amount > entry.held) {
        reject(event, 'Assignment exceeds the funded budget or has inconsistent parties.');
        continue;
      }
      add('buyerChange', entry.held - event.amount);
      Object.assign(entry, { status: 'assigned', worker: event.to, price: event.amount, held: event.amount, assign: event.tx });
    } else if (event.type === 'submitted') {
      if (entry.status !== 'assigned' || event.actor !== entry.worker || !hash.test(event.proof ?? '')) {
        reject(event, 'Proof commitment does not match the assigned worker.');
        continue;
      }
      Object.assign(entry, { status: 'submitted', proof: event.proof, submit: event.tx });
    } else if (event.type === 'disputed') {
      if (!['submitted', 'disputed'].includes(entry.status) || event.proof && event.proof !== entry.proof) {
        reject(event, 'Dispute does not match the submitted proof.');
        continue;
      }
      entry.status = 'disputed';
    } else if (event.type === 'settled') {
      const refund = event.buyerRefund ?? 0;
      const split = event.split;
      const validAmount = money(event.amount) && event.amount > 0;
      const validSplit = !split || refund === 0 && split.lead === entry.worker && split.partner && split.partner !== split.lead &&
        money(split.leadAmount) && money(split.partnerAmount) && split.partnerAmount > 0 && validAmount &&
        BigInt(split.leadAmount) + BigInt(split.partnerAmount) === BigInt(event.amount);
      const award = checkpoint.get(event.job);
      const expectedSplit = award?.swarm;
      const expectedPartial = award?.disputeResolution;
      if (!['submitted', 'disputed'].includes(entry.status) || event.proof !== entry.proof ||
          !validAmount || !money(refund) || event.amount > entry.held || refund !== entry.held - event.amount ||
          (refund > 0 && event.actor !== 'panel') || !validSplit ||
          Boolean(split) !== Boolean(expectedSplit) ||
          split && (split.partner !== expectedSplit.partner || split.partnerAmount !== expectedSplit.fee) ||
          refund > 0 && (expectedPartial?.workerAmount !== event.amount || expectedPartial.buyerAmount !== refund)) {
        reject(event, 'Settlement must conserve the awarded escrow and bind the submitted proof and recipient allocation.');
        continue;
      }
      add('workerPaid', event.amount);
      add('buyerRefunded', refund);
      Object.assign(entry, { status: 'settled', held: 0, settle: event.tx });
    } else if (event.type === 'refunded') {
      if (event.amount !== entry.held || !money(event.amount) || event.amount === 0 ||
          journal.deployment?.trustVersion === 2 && ['submitted', 'disputed'].includes(entry.status) && !checkpoint.get(event.job)?.arbitrated) {
        reject(event, 'Refund must return exactly the remaining escrow once.');
        continue;
      }
      add('buyerRefunded', event.amount);
      Object.assign(entry, { status: 'refunded', held: 0, refund: event.tx });
    }
    if (event.tx) transactions.set(event.tx, { type: event.type, scope });
  }

  const indexed = new Set();
  for (const job of journal.jobs) {
    if (indexed.has(job.key)) flag('escrow-replay-job-mismatch', job.key, 'Duplicate job in the market checkpoint.');
    indexed.add(job.key);
    const entry = jobs.get(job.key);
    if (!entry && ['preparing', 'skipped'].includes(job.status)) continue;
    if (!entry || entry.status !== job.status || entry.buyer !== job.buyer || entry.budget !== job.budget ||
        (entry.price ?? null) !== (job.price ?? null) || (entry.worker ?? null) !== (job.worker ?? null) ||
        (entry.proof ?? null) !== (job.proof ?? null) || (entry.project ?? null) !== (job.projectId ?? null) ||
        ['fund', 'post', 'assign', 'submit', 'settle', 'refund'].some(key => (entry[key] ?? null) !== (job.transactions?.[key] ?? null))) {
      flag('escrow-replay-job-mismatch', job.key, 'The job checkpoint conflicts with its confirmed financial event history.');
    }
  }
  for (const [key] of jobs) if (!indexed.has(key)) flag('escrow-replay-job-mismatch', key, 'Confirmed financial history has no corresponding job.');
  for (const project of Object.values(journal.projects ?? {})) {
    if (project.status !== 'funded') continue;
    const group = projects.get(project.key);
    if (!group || !money(project.budget) || group.total !== BigInt(project.budget) ||
        group.tx !== project.fundingTransaction || group.buyer !== project.buyer ||
        !Array.isArray(project.children) || group.jobs.size !== project.children.length ||
        group.jobs.size !== new Set(project.children).size ||
        project.children.some(key => !group.jobs.has(key))) {
      flag('escrow-replay-project-mismatch', project.key, 'Milestone allocations differ from the project funding commitment.');
    }
  }
  for (const key of projects.keys()) if (journal.projects?.[key]?.status !== 'funded')
    flag('escrow-replay-project-mismatch', key, 'Milestone funding has no corresponding funded project.');

  const held = [...jobs.values()].reduce((sum, job) => sum + BigInt(job.held), 0n);
  let checkpointHeld = 0n;
  for (const job of journal.jobs) {
    if (!heldStatuses.has(job.status)) continue;
    const amount = ['open', 'blocked'].includes(job.status) ? job.budget : job.price;
    if (!money(amount) || amount === 0) flag('escrow-replay-job-mismatch', job.key, 'Funded checkpoint has an invalid liability.');
    else checkpointHeld += BigInt(amount);
  }
  if (held !== checkpointHeld || totals.funded !== totals.buyerChange + totals.workerPaid + totals.buyerRefunded + held)
    flag('escrow-replay-balance', null, 'Reconstructed escrow liabilities and confirmed transfers do not balance.');
  return { status: incidentCount ? 'attention' : 'passed', eventCount: processed, jobCount: jobs.size, projectCount: projects.size,
    incidentCount, incidents, amounts: Object.fromEntries(Object.entries({ ...totals, held, checkpointHeld }).map(([name, value]) => [name, value.toString()])) };
}

function financialOutcomes(journal) {
  return new Map(journal.jobs.filter(job => !['preparing', 'skipped'].includes(job.status)).map(job => [job.key, {
    status: job.status, buyer: job.buyer, worker: job.worker ?? null, budget: job.budget, price: job.price ?? null,
    proof: job.proof ?? null, project: job.projectId ?? null, arbitrated: Boolean(job.arbitrated),
    partner: job.swarm?.status === 'paid' ? job.swarm.partner : null,
    partnerAmount: job.swarm?.status === 'paid' ? job.swarm.fee : 0,
    partialWorker: job.disputeResolution?.workerAmount ?? null,
    partialBuyer: job.disputeResolution?.buyerAmount ?? null,
  }]));
}

/** Compare two outputs produced by replaying the same jobs against two builds.
 * Contract addresses, transaction hashes and execution timing may differ. Job
 * identities must be normalized before comparison so a changed recipient or
 * a coherently changed award cannot hide behind matching aggregate balances.
 */
export function compareEscrowReplays(baseline, candidate) {
  const before = replayEscrowJournal(baseline);
  const after = replayEscrowJournal(candidate);
  const left = financialOutcomes(baseline), right = financialOutcomes(candidate);
  const changes = [];
  let changeCount = 0;
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const original = left.get(key), next = right.get(key);
    const fields = !original || !next ? ['job'] : Object.keys(original).filter(field => original[field] !== next[field]);
    if (fields.length) {
      changeCount++;
      if (changes.length < 20) changes.push({ job: key, fields });
    }
  }
  const totalsMatch = Object.keys(before.amounts).every(key => before.amounts[key] === after.amounts[key]);
  return { status: before.status === 'passed' && after.status === 'passed' && totalsMatch && changeCount === 0 ? 'passed' : 'attention',
    totalsMatch, changeCount, changes, baseline: before, candidate: after };
}
