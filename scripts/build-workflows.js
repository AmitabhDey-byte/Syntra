import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const validate = events => `const e = $input.first().json.body;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => typeof value === 'string' && /^0x[a-f0-9]{64}$/i.test(value);
if (e?.schema !== 'relay.market.v1' || !['live','test'].includes(e.mode) || !${JSON.stringify(events)}.includes(e.event)) throw new Error('Unsupported Relay event');
if (typeof e.deliveryId !== 'string' || e.deliveryId.length > 200 || !integer(e.amount) || !integer(e.job?.budget) || !integer(e.chain?.chainId) || !e.chain?.symbol || !Number.isFinite(Date.parse(e.occurredAt))) throw new Error('Invalid event envelope');
if (e.mode === 'live' && (!hash(e.transaction?.hash) || !integer(e.transaction?.block) || !hash(e.job?.key))) throw new Error('Expected a confirmed transaction and job commitment');
return [{json:{...e,flags:[],metrics:{}}}];`;

const ledger = [
  ['Validate receipt envelope', validate(['settled', 'refunded'])],
  ['Reconcile committed funds', `const e = $input.first().json;
const legacyPricing = !Object.hasOwn(e.job,'price');
const validPrice = Number.isSafeInteger(e.job.price) && e.job.price > 0 && e.job.price <= e.job.budget;
const reserved = validPrice ? e.job.price : legacyPricing && e.amount > 0 && e.amount <= e.job.budget ? e.amount : e.job.budget;
const buyerChange = e.job.budget - reserved;
if (e.event === 'settled' && !validPrice) e.flags.push(legacyPricing ? 'Historical payload lacks the assigned price' : 'Missing or invalid assigned price');
if (e.amount !== reserved || e.amount + buyerChange !== e.job.budget) e.flags.push('Escrow reconciliation mismatch');
e.metrics = {budget:e.job.budget,reserved,buyerChange,escrowReleased:e.amount,legacyPricing,leadSeconds:Math.max(0,Math.round((Date.parse(e.occurredAt)-Date.parse(e.job.created))/1000)) || 0};
return [{json:e}];`],
  ['Audit proof and distribution', `const e = $input.first().json;
const hash = value => typeof value === 'string' && /^0x[a-f0-9]{64}$/i.test(value);
const {split,swarm} = e;
if (e.event === 'settled' && e.mode === 'live' && !hash(e.job.proof)) e.flags.push('Missing parent proof');
if (e.event === 'refunded' && split) e.flags.push('Refund incorrectly includes a payout split');
if (e.event === 'settled' && swarm && !split) e.flags.push('Swarm settlement lacks a distribution');
if (split) {
  if (!swarm?.accepted || !hash(swarm.proof) || split.lead !== e.job.worker || split.partner !== swarm.partner || split.partnerAmount !== swarm.fee || !Number.isSafeInteger(split.leadAmount) || !Number.isSafeInteger(split.partnerAmount) || split.leadAmount <= 0 || split.partnerAmount <= 0 || split.leadAmount + split.partnerAmount !== e.amount) e.flags.push('Invalid atomic payout split');
  e.metrics.leadPayout = split.leadAmount;
  e.metrics.partnerPayout = split.partnerAmount;
} else { e.metrics.leadPayout = e.event === 'settled' ? e.amount : 0; e.metrics.partnerPayout = 0; }
e.metrics.dataSpend = e.dataSpend || 0;
e.metrics.leadNetBeforeGas = e.metrics.leadPayout - e.metrics.dataSpend;
return [{json:e}];`],
  ['Classify reconciliation', `const e = $input.first().json;
e.review = e.flags.length > 0;
e.outcome = e.event === 'refunded' ? 'Refund reconciled' : e.split ? 'Swarm payout reconciled' : 'Settlement reconciled';
e.detail = e.event === 'refunded' ? 'Remaining escrow returned to the buyer.' : 'Committed budget, proof and payout distribution reconcile.';
return [{json:e}];`],
];

const spend = [
  ['Validate payment envelope', validate(['x402'])],
  ['Calculate 24-hour exposure', `const e = $input.first().json;
if (!Number.isSafeInteger(e.spent24h) || !Number.isSafeInteger(e.cap) || e.cap <= 0 || e.spent24h < e.amount || (e.purchaseCount24h != null && (!Number.isSafeInteger(e.purchaseCount24h) || e.purchaseCount24h < 1))) throw new Error('Invalid rolling spend window');
const utilisation = Math.round(e.spent24h * 100 / e.cap);
if (utilisation >= 100) e.flags.push('Rolling spend cap reached');
else if (utilisation >= 80) e.flags.push('Approaching spend cap');
e.metrics = {purchaseAmount:e.amount,spent24h:e.spent24h,cap:e.cap,utilisation,purchaseCount:e.purchaseCount24h ?? null,remainingCap:Math.max(0,e.cap-e.spent24h)};
return [{json:e}];`],
  ['Assess job margin and frequency', `const e = $input.first().json;
const price = Number.isSafeInteger(e.job.price) && e.job.price > 0 ? e.job.price : e.job.budget;
const total = e.dataSpend || e.amount;
const partnerFee = e.swarm?.fee || 0;
const projectedMargin = price - total - partnerFee;
if (projectedMargin < 0) e.flags.push('Projected job margin is negative');
if (total * 100 >= price * 40) e.flags.push('Data costs are at least 40% of job revenue');
if (e.purchaseCount24h >= 5) e.flags.push('High purchase frequency');
Object.assign(e.metrics,{jobPrice:price,dataSpend:total,projectedMargin,partnerFee});
return [{json:e}];`],
  ['Classify spend exposure', `const e = $input.first().json;
e.review = e.flags.length > 0;
e.outcome = e.metrics.utilisation >= 100 ? 'Spend cap reached' : 'Spend within cap';
e.detail = e.job.worker + ' used ' + e.metrics.utilisation + '% of its rolling limit. Projected margin is ' + e.metrics.projectedMargin + ' atomic units.';
return [{json:e}];`],
];

const negotiation = [
  ['Validate negotiation event', validate(['bid', 'counter', 'assigned'])],
  ['Reconstruct offer curve', `const e = $input.first().json;
const c = e.competition;
if (!c || !Number.isSafeInteger(c.count) || !Number.isSafeInteger(c.unique) || !Number.isSafeInteger(c.counters) || c.count < c.unique || c.counters > c.count || c.unique < 1 || !Number.isSafeInteger(c.best) || !Number.isSafeInteger(c.worst) || c.best > c.worst || c.best <= 0) throw new Error('Invalid offer history');
if (e.amount > e.job.budget || e.amount <= 0) e.flags.push('Offer violates budget');
const improvement = c.openingBest == null ? 0 : Math.max(0,c.openingBest-c.best);
e.metrics = {offers:c.count,participants:c.unique,counters:c.counters,bestBid:c.best,spread:c.worst-c.best,priceImprovement:improvement,budgetSavings:e.job.budget-c.best};
return [{json:e}];`],
  ['Assess competition', `const e = $input.first().json;
const c = e.competition;
if (e.event === 'counter' && c.decision?.previous != null && e.amount >= c.decision.previous) e.flags.push('Counteroffer did not reduce previous price');
if (e.event === 'assigned' && c.unique < 2) e.flags.push('Assignment lacks multiple competing specialists');
e.metrics.compressionPct = c.openingBest ? Math.round(e.metrics.priceImprovement*100/c.openingBest) : 0;
return [{json:e}];`],
  ['Review buyer ranking', `const e = $input.first().json;
if (e.event === 'assigned') {
  const ranking = e.competition.ranking || [];
  if (e.competition.externalDecision && e.competition.selectedPrice !== e.amount) e.flags.push('Independent buyer assignment does not match a confirmed offer');
  if (!e.competition.externalDecision && !ranking.length && e.mode === 'live') e.flags.push('Historical assignment has no recorded decision ranking');
  const winner = ranking.find(candidate => candidate.agent === e.job.worker);
  if (ranking.length && (!winner || winner.price !== e.amount || winner.adjustedCost > Math.min(...ranking.map(candidate => candidate.adjustedCost)))) e.flags.push('Assignment does not match ranking');
  e.metrics.winner = e.job.worker;
  e.metrics.agreedPrice = e.amount;
  e.metrics.decisionMode = e.competition.externalDecision ? 'Independent wallet' : 'Engine ranking';
  if (winner) e.metrics.winnerScore = winner.adjustedCost;
}
e.review = e.flags.length > 0;
e.outcome = e.event === 'assigned' ? 'Buyer decision analyzed' : 'Offer curve updated';
e.detail = e.metrics.participants + ' competing specialists, ' + e.metrics.counters + ' counteroffers, ' + e.metrics.compressionPct + '% price improvement.';
return [{json:e}];`],
];

const swarm = [
  ['Validate collaboration event', validate(['swarm-offered','swarm-accepted','swarm-proof','settled','refunded'])],
  ['Validate escrow terms', `const e = $input.first().json;
const s = e.swarm;
if (!s || typeof s.lead !== 'string' || typeof s.partner !== 'string' || s.lead === s.partner || !Number.isSafeInteger(s.fee) || !Number.isSafeInteger(e.job.price)) throw new Error('Invalid swarm terms');
if (s.fee <= 0 || s.fee > Math.floor(e.job.price/2) || s.lead !== e.job.worker) e.flags.push('Share or participant violates escrow terms');
e.metrics = {lead:s.lead,partner:s.partner,partnerFee:s.fee,partnerSharePct:Math.round(s.fee*100/e.job.price),leadAmount:e.job.price-s.fee};
return [{json:e}];`],
  ['Audit collaboration evidence', `const e = $input.first().json;
const s = e.swarm;
const hash = value => typeof value === 'string' && /^0x[a-f0-9]{64}$/i.test(value);
if (e.mode === 'live' && !hash(s.offerTx)) e.flags.push('Missing offer receipt');
if (['swarm-accepted','swarm-proof','settled'].includes(e.event) && (!s.accepted || (e.mode === 'live' && !hash(s.acceptTx)))) e.flags.push('Missing partner acceptance');
if (['swarm-proof','settled'].includes(e.event) && e.mode === 'live' && (!hash(s.proof) || !hash(s.proofTx))) e.flags.push('Missing committed shard proof');
if (e.event === 'swarm-offered' && (e.actor !== s.lead || e.amount !== s.fee)) e.flags.push('Offer actor or fee mismatch');
if (e.event === 'swarm-accepted' && (e.actor !== s.partner || e.amount !== s.fee)) e.flags.push('Acceptance actor or fee mismatch');
if (e.event === 'swarm-proof' && e.actor !== s.partner) e.flags.push('Proof actor mismatch');
e.metrics.accepted = s.accepted;
e.metrics.proofCommitted = Boolean(s.proof);
return [{json:e}];`],
  ['Reconcile terminal payout', `const e = $input.first().json;
const split = e.split;
if (e.event === 'settled') {
  if (!split || split.lead !== e.swarm.lead || split.partner !== e.swarm.partner || split.partnerAmount !== e.swarm.fee || split.leadAmount !== e.job.price-e.swarm.fee || split.leadAmount+split.partnerAmount !== e.amount) e.flags.push('Terminal payout distribution mismatch');
  e.metrics.partnerPaid = split?.partnerAmount || 0;
  e.metrics.leadPaid = split?.leadAmount || 0;
} else if (e.event === 'refunded') {
  if (split || e.amount !== e.job.price) e.flags.push('Unexpected refund distribution');
  e.metrics.partnerPaid = 0;
  e.metrics.leadPaid = 0;
}
e.review = e.flags.length > 0;
e.outcome = {'swarm-offered':'Subcontract offered','swarm-accepted':'Partner accepted','swarm-proof':'Shard proof committed',settled:'Atomic swarm payout verified',refunded:'Swarm refunded'}[e.event];
e.detail = e.swarm.lead + ' and ' + e.swarm.partner + ' have a ' + e.metrics.partnerSharePct + '% partner share.';
return [{json:e}];`],
];

const acknowledgement = review => `const e = $input.first().json;
const summary = (e.mode === 'test' ? 'Connection test. ' : '') + ${review ? "e.flags.join('; ') + '. '" : "''"} + e.detail;
return [{json:{accepted:true,deliveryId:e.deliveryId,outcome:${review ? "'Review required: ' + e.outcome" : 'e.outcome'},severity:${review ? "'warning'" : "'normal'"},summary,metrics:e.metrics,receipt:e.transaction,job:e.job?.key ?? null}}];`;

function createWorkflow(id, name, path, stages) {
  const hook = { parameters: { httpMethod: 'POST', path, authentication: 'headerAuth', responseMode: 'lastNode', responseData: 'firstEntryJson', options: {} },
    id: `hook-${path}`, name: 'Relay webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: path,
    credentials: { httpHeaderAuth: { id: 'RelayHeaderAuth01', name: 'Relay Webhook Token' } } };
  const node = ([label, code], index, y = 0) => ({ parameters: { mode: 'runOnceForAllItems', jsCode: code }, id: `${id}-code-${index}-${y}`, name: label,
    type: 'n8n-nodes-base.code', typeVersion: 2, position: [250 * (index+1), y] });
  const steps = stages.map((stage, index) => node(stage, index));
  const branch = { parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 }, conditions: [{ id: `${id}-risk`, leftValue: '={{ $json.review }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} },
    id: `${id}-branch`, name: 'Needs review?', type: 'n8n-nodes-base.if', typeVersion: 2.2, position: [250*(stages.length+1), 0] };
  const warning = node(['Return review record', acknowledgement(true)], stages.length+1, -100);
  const normal = node(['Return confirmed report', acknowledgement(false)], stages.length+1, 100);
  const nodes = [hook,...steps,branch,warning,normal];
  const link = target => [{ node: target.name, type: 'main', index: 0 }];
  const connections = {};
  for (let i = 0; i < stages.length + 1; i++) connections[nodes[i].name] = { main: [link(nodes[i+1])] };
  connections[branch.name] = { main: [link(warning), link(normal)] };
  return { id, name: `Relay Market · ${name}`, active: false, nodes, connections, settings: { executionOrder: 'v1', saveDataErrorExecution: 'all', saveDataSuccessExecution: 'all' }, pinData: {} };
}

const workflows = [
  ['relay-settlement-journal.json','RelayLedgerV1','Settlement journal','relay-settlements',ledger],
  ['relay-x402-spend-monitor.json','RelaySpendV1','x402 spend monitor','relay-x402-spend',spend],
  ['relay-negotiation-intelligence.json','RelayNegotiationV1','Negotiation intelligence','relay-negotiation',negotiation],
  ['relay-swarm-assurance.json','RelaySwarmV1','Swarm lifecycle assurance','relay-swarm',swarm],
];

const checkOnly = process.argv.includes('--check');
const tempDir = checkOnly ? await mkdtemp(join(tmpdir(), 'syntra-workflows-')) : null;

try {
  for (const [file,id,name,path,stages] of workflows) {
    const generated = JSON.stringify(createWorkflow(id,name,path,stages), null, 2) + '\n';
    const committedUrl = new URL(`../workflows/${file}`, import.meta.url);
    if (checkOnly) {
      await writeFile(join(tempDir, file), generated);
      const committed = (await readFile(committedUrl, 'utf8')).replace(/\r\n/g, '\n');
      if (committed !== generated) {
        console.error(`Workflow export drift in ${file}; run npm run build:workflows.`);
        process.exitCode = 1;
      } else {
        console.log(`Verified ${file}`);
      }
    } else {
      await writeFile(committedUrl, generated);
      console.log(`Built ${file}`);
    }
  }
} finally {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
}
