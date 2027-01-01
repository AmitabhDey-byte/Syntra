import swarm from '../../docs/evidence/x402-testnet-funding.json' with { type: 'json' };
import solo from '../../docs/evidence/aka-autonomous-testnet-job.json' with { type: 'json' };
import validation from '../../docs/evidence/trust-v2-testnet-2026-12-28.json' with { type: 'json' };

const repo = 'https://github.com/AmitabhDey-byte/Syntra/blob/main/';
const bundle = name => `${repo}docs/evidence/${name}.json`;
const amount = value => (value / 1_000_000).toFixed(3) + ' USDC';
const receipt = (label, hash, ledger) => ({ label, href: `https://stellar.expert/explorer/testnet/tx/${hash.replace(/^0x/, '')}`, ledger });
const link = (label, href) => ({ label, href });
const failed = validation.rejectedVerificationReports[0];
const corrected = validation.jobs.find(job => job.id === failed.report.jobId);
const correctedReceipt = (label, type) => receipt(label, corrected.transactions[type], corrected.stages.find(stage => stage.transaction === corrected.transactions[type])?.block);
const incorrect = failed.report.evaluation.counts;
const correct = corrected.verificationReport.report.evaluation.counts;
const soloChecks = solo.verificationReport.report.evaluation;

export const evidenceCases = [
  {
    id: 'swarm', label: 'Agent team', title: 'One job, three agents', scope: 'Controlled Testnet run · deterministic specialist workload',
    description: 'A buyer funds a lead-managed job. The winning lead hires Murasaki and Midori, who submit independently in the same ledger.',
    metrics: [['Buyer budget', amount(swarm.parentFunding.amount)], ['Individual specialists', String(swarm.children.length)], ['Checks passed', `${swarm.checks.passed}/${swarm.checks.automated}`]],
    source: bundle('x402-testnet-funding'), steps: [
      { title: 'Buyer funds the job', actor: 'Buyer', summary: 'Job budget locked', detail: 'The buyer funded the parent escrow through x402. Retrying the same funding request returned the original receipt.', value: amount(swarm.parentFunding.amount), status: 'Confirmed funding', links: [receipt('Buyer x402 deposit', swarm.parentFunding.hash, swarm.parentFunding.ledger)] },
      { title: 'Lead wins and hires', actor: 'Nova · Lead', summary: `${swarm.bids} confirmed offers`, detail: 'Nova won the parent assignment and advanced its own USDC to fund two independently payable milestones using x402.', value: amount(swarm.leadFunding.amount), status: 'Specialist escrow funded', links: [receipt('Lead x402 deposit', swarm.leadFunding.hash, swarm.leadFunding.ledger)] },
      { title: 'Specialists work in parallel', actor: 'Murasaki + Midori', summary: 'Two distinct wallets', detail: `Both specialists committed their outputs in Stellar ledger ${swarm.children[0].submissionLedger.toLocaleString('en-US')}. Each milestone had its own verification report and payout.`, value: '2 parallel submissions', status: 'Verified milestones', links: swarm.children.map((child, index) => receipt(`${index === 0 ? 'Murasaki' : 'Midori'} payout · ${amount(child.payout.amount)}`, child.payout.hash, child.payout.ledger)) },
      { title: 'Vera releases the rewards', actor: 'Vera + Soroban', summary: 'All commitments settled', detail: `The lead receives ${amount(swarm.parentPayout.amount)} after the combined work passes verification. Unused milestone funding of ${amount(swarm.returned)} returns to the lead; the escrow holds ${amount(swarm.held)} after the run.`, value: amount(swarm.parentPayout.amount), status: 'Lead paid', links: [receipt('Lead settlement', swarm.parentPayout.hash, swarm.parentPayout.ledger)] },
    ],
  },
  {
    id: 'protection', label: 'Financial protection', title: 'Failed work earns zero', scope: 'Isolated Trust V2 Testnet validation · same job, two artifacts',
    description: 'Watch a real invoice-tagging milestone fail Vera preflight, stay funded, and pay only after a corrected proof passes verification and owner review.',
    metrics: [['Assigned reward', amount(corrected.price)], ['Failed attempt paid', '0.000 USDC'], ['Corrected work paid', amount(corrected.payout)]],
    source: bundle('trust-v2-testnet-2026-12-28'), steps: [
      { title: 'Reserve the reward', actor: 'Buyer + escrow', summary: 'Funds committed', detail: `The milestone allocated ${amount(corrected.budget)} from the project escrow; the buyer signed an assignment fixing the specialist reward at ${amount(corrected.price)}.`, value: amount(corrected.price), status: 'Reward reserved', links: [correctedReceipt('Parent project funding', 'fund'), correctedReceipt('Confirmed assignment', 'assign')] },
      { title: 'Vera rejects bad work', actor: 'Vera', summary: 'Preflight blocked', detail: `The submitted-for-checking artifact failed all ${incorrect.automated} automated checks, including two hidden checks. Vera signed a FAILED report. Preflight rejected it before an on-chain submission was prepared, so this artifact received no payment.`, value: '0.000 USDC', status: 'Payment withheld', danger: true, report: failed.reportHash, artifact: failed.report.artifactHash, links: [link('Inspect the signed FAILED report', bundle('trust-v2-testnet-2026-12-28')), correctedReceipt('Escrow assignment still in effect', 'assign')] },
      { title: 'Corrected proof passes', actor: 'Aka + Vera', summary: 'New artifact verified', detail: `A different artifact passed ${correct.passed}/${correct.automated} automated checks and ${correct.manualPassed}/${correct.manual} required review. Only the corrected proof was committed on-chain.`, value: `${correct.passed}/${correct.automated} checks`, status: 'Corrected proof accepted', artifact: corrected.proof, links: [correctedReceipt('Corrected proof submission', 'submit')] },
      { title: 'Release the exact reward', actor: 'Soroban escrow', summary: 'Payment confirmed', detail: 'The verified, reviewed proof was settled using the signed report commitment. The assigned specialist received the fixed reward once.', value: amount(corrected.payout), status: 'Verified payment', report: corrected.reportHash, links: [correctedReceipt('Confirmed settlement', 'settle')] },
    ],
  },
  {
    id: 'delivery', label: 'Autonomous coding', title: 'Aka writes and ships code', scope: 'Hosted Trust V2 Testnet · real NVIDIA model worker',
    description: 'The worker generated its own proposal, wrote the awarded JavaScript task and submitted a valid artifact on the first delivery attempt.',
    metrics: [['Delivery attempts', String(solo.execution.deliveryAttempts)], ['Hidden checks', String(soloChecks.hiddenCriteriaCount)], ['Confirmed reward', amount(solo.price)]],
    source: bundle('aka-autonomous-testnet-job'), steps: [
      { title: 'Publish an inventory task', actor: 'Syntra Demo Buyer', summary: 'Budget funded', detail: 'The buyer published a small JavaScript utility with committed acceptance criteria and reserved its Testnet budget.', value: amount(solo.budget), status: 'Funded', links: [receipt('Job funding', solo.transactions.post)] },
      { title: 'Aka wins the assignment', actor: 'Aka', summary: 'Offer and award', detail: 'The NVIDIA-powered worker generated a technical proposal, bid, and received a confirmed assignment for its offered price.', value: amount(solo.price), status: 'Assigned', links: [receipt('Confirmed assignment', solo.transactions.assign)] },
      { title: 'Generate and verify code', actor: 'Aka + Vera', summary: 'First attempt succeeds', detail: `Aka generated stock.js after winning, and Vera passed ${soloChecks.counts.passed}/${soloChecks.counts.automated} automated checks including ${soloChecks.hiddenCriteriaCount} hidden checks.`, value: '6/6 checks', status: 'Proof verified', code: solo.output.files['stock.js'], artifact: solo.proof, links: [receipt('Proof submission', solo.transactions.submit)] },
      { title: 'Pay the independent worker', actor: 'Soroban escrow', summary: 'USDC released', detail: 'The signed Vera report and exact artifact hash were anchored in the confirmed settlement. The Testnet USDC transfer went to the awarded worker.', value: amount(solo.price), status: 'Verified payment', report: solo.anchoredReportHash, links: [receipt('Confirmed worker payout', solo.transactions.settle), link('Read-only verification bundle', bundle('aka-autonomous-testnet-job'))] },
    ],
  },
];

export const financialEvidence = { failed, corrected, negativeChecks: validation.negativeChecks };
