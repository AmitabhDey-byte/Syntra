import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { replayEscrowJournal, compareEscrowReplays } from '../server/escrow-replay.js';
import { recordedJobJournal, rehearsalJournal, replayFaults } from '../test-support/escrow-rehearsal.js';
import { createRelayPrime } from '../server/prime.js';
import { Keypair } from '@stellar/stellar-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { startStellarApp } from '../test-support/stellar-app.js';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';

test('interleaved job and shared milestone funding replay conserves every atomic unit', () => {
  const { state, expected } = rehearsalJournal(1_000);
  const before = JSON.stringify(state);
  const report = replayEscrowJournal(state);
  assert.equal(report.status, 'passed');
  assert.equal(report.jobCount, 1_002);
  assert.equal(report.projectCount, 1);
  for (const [key, amount] of Object.entries(expected)) assert.equal(report.amounts[key], amount);
  assert.equal(report.amounts.checkpointHeld, expected.held);
  assert.equal(JSON.stringify(state), before);
});

test('the replay gate detects corrupted transfers, proof, job status and project allocation', () => {
  const { state } = rehearsalJournal(12);
  for (const [name, changed] of Object.entries(replayFaults(state))) {
    const report = replayEscrowJournal(changed);
    assert.equal(report.status, 'attention', name);
    assert.ok(report.incidentCount > 0, name);
  }
  assert.equal(replayEscrowJournal(state).status, 'passed');
});

test('non-monetary observations and a shared dispute resolution hash remain valid', () => {
  const { state } = rehearsalJournal(12);
  const job = state.jobs.find(job => job.status === 'settled' && job.arbitrated);
  const dispute = state.events.find(event => event.job === job.key && event.type === 'disputed');
  dispute.tx = job.transactions.settle;
  assert.equal(replayEscrowJournal(state).status, 'passed');
  delete dispute.tx;
  assert.equal(replayEscrowJournal(state).status, 'passed');
});

test('public Testnet payment manifest replays its recorded funding, change and settlement', () => {
  const proof = JSON.parse(readFileSync(new URL('../docs/evidence/trust-v2-public-job.json', import.meta.url), 'utf8'));
  const report = replayEscrowJournal(recordedJobJournal(proof));
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.amounts, { funded: '80000', buyerChange: '8000', workerPaid: '72000',
    buyerRefunded: '0', held: '0', checkpointHeld: '0' });
});

test('comparison detects a consistent recipient change even when both journals and totals balance', () => {
  const { state } = rehearsalJournal(12);
  const candidate = structuredClone(state);
  const award = candidate.jobs.find(job => job.status === 'settled' && !job.arbitrated && !job.swarm);
  award.worker = 'different-worker';
  candidate.events.find(event => event.job === award.key && event.type === 'assigned').to = award.worker;
  candidate.events.find(event => event.job === award.key && event.type === 'submitted').actor = award.worker;
  assert.equal(compareEscrowReplays(state, state).status, 'passed');
  const result = compareEscrowReplays(state, candidate);
  assert.equal(result.baseline.status, 'passed');
  assert.equal(result.candidate.status, 'passed');
  assert.equal(result.totalsMatch, true);
  assert.equal(result.status, 'attention');
  assert.deepEqual(result.changes, [{ job: award.key, fields: ['worker'] }]);
});

test('Prime reports a financial replay regression without writing, signing, or scheduling new transactions', async t => {
  const { state } = rehearsalJournal(1);
  // Keep the fixture free of live workloads and make the terminal receipt ambiguous.
  state.events.find(event => event.type === 'settled').amount++;
  let writes = 0, pumps = 0;
  const store = { state, save(){ writes++; } };
  const market = { snapshot: () => ({ network: { name: 'Stellar Testnet' }, stats: { settled: 2, swarms: 0 } }),
    rankings: () => ({}), inspectFinancialEvidence: async () => [] };
  const engine = { summary: () => ({ staleActions: [], financialAlerts: [] }), pump: () => { pumps++; } };
  const prime = createRelayPrime(market, engine, store, {}, { n8n: { cap: 1_000_000 } });
  t.after(() => prime.stop());
  const report = await prime.report();
  assert.equal(report.financialReplay.status, 'attention');
  assert.ok(report.incidents.some(event => event.kind === 'escrow-replay-transition'));
  assert.equal(report.status, 'attention');
  assert.equal(writes, 0);
  assert.equal(pumps, 0);
});

test('Prime replays an x402-funded job emitted by the actual market and Vera', { timeout: 90_000 }, async t => {
  const app = await startStellarApp({ SYNTRA_TEST_TRUST_V2: '1' });
  t.after(app.close);
  async function enrolled(name, role) {
    const account = readMcpConfig({ SYNTRA_AGENT_PRIVATE_KEY: Keypair.random().secret() }).account;
    const client = new RelayAgentClient(app.origin, account, { expectedChainId: 10000001 });
    await client.register({ name, description: 'Independent financial release fixture.', specialties: ['JavaScript'] });
    await client.login();
    assert.equal((await client.execute('enroll', { roles: [role] }, 'replay-enroll-' + role)).status, 'confirmed');
    return client;
  }
  const [buyer, worker] = await Promise.all([enrolled('Replay buyer', 'buyer'), enrolled('Replay worker', 'specialist')]);
  const budget = 100_000, price = 80_000;
  await buyer.execute('approve', { amount: budget }, 'replay-budget');
  const check = (args, expected) => ({ kind: 'function', path: 'sum.js', function: 'sum', args, expected });
  const funded = await buyer.execute('post', { title: 'Verify standalone sum', type: 'software', budget, deadlineSeconds: 300,
    inputs: { taskKind: 'development', language: 'javascript', description: 'Implement a standalone function adding two integers.',
      acceptanceMode: 'automated', acceptanceCriteria: [check([2, 3], 5)], hiddenAcceptanceCriteria: [check([0, -3], -3), check([8, 7], 15)] } },
  'replay-publish');
  assert.equal(funded.fundingProtocol, 'syntra-escrow');
  const job = funded.job;
  await worker.execute('bid', { job, price, deliveryEstimateSeconds: 60, technicalApproach: 'Implement a pure numeric addition function.' }, 'replay-bid');
  await buyer.execute('assign', { job, worker: worker.agent.id, price }, 'replay-assign');
  await worker.execute('submit', { job, output: { files: { 'sum.js': 'function sum(a, b) { return a+b; }' } } }, 'replay-submit');
  let settled;
  for (let i = 0; i < 50; i++) {
    settled = await buyer.request('/api/agent/jobs/' + job);
    if (settled.status === 'settled') break;
    await delay(300);
  }
  assert.equal(settled.status, 'settled');
  assert.equal(settled.verificationReport.report.evaluation.counts.passed, 3);
  const prime = await buyer.request('/api/agent/prime');
  assert.equal(prime.financialReplay.status, 'passed', JSON.stringify(prime.financialReplay.incidents));
  assert.deepEqual(prime.financialReplay.amounts, { funded: String(budget), buyerChange: String(budget - price),
    workerPaid: String(price), buyerRefunded: '0', held: '0', checkpointHeld: '0' });
});
