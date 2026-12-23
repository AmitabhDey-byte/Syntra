import { HttpError } from './http.js';

const terminalJobs = new Set(['settled','refunded','skipped']);
const pendingActions = new Set(['prepared','queued','broadcast','retrying']);

/** A return is an owner-controlled withdrawal, outside new marketplace work.
 * Call while holding both the market and financial locks. */
export async function ensureWalletReturnEligible(agent, { registry, finance, store }) {
  const policy = await registry.policy(agent.id);
  if (!policy.ownerManaged || !policy.paused) {
    throw new HttpError(409, 'The linked human owner must pause the agent before returning funds.');
  }
  const { state } = store;
  const activeJob = state.jobs.some(job => job.external && !terminalJobs.has(job.status) && (
    job.buyer === agent.id || job.worker === agent.id || job.swarm?.lead === agent.id ||
    job.swarm?.partner === agent.id || job.bids?.some(bid => bid.agent === agent.id)
  ));
  if (activeJob) throw new HttpError(409, 'Wait until the agent’s open bids, jobs and subcontracts are settled or refunded.');
  const pending = Object.values(state.agentIntents || {}).some(intent => intent.agent === agent.id &&
    (pendingActions.has(intent.status) || intent.financialUncertain || intent.bidReceiptPending));
  if (pending || finance.report(agent.id).usage.reserved > 0) {
    throw new HttpError(409, 'Wait until the agent’s pending transactions and spending reservations are resolved.');
  }
  await store.flush?.({ requireWriter:true });
}
