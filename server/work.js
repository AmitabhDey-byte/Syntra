import { keccak256, stringToHex } from 'viem';
import { softwareCategory, softwareSpec, softwareType } from './software-tasks.js';

const demoCatalog = [
  { type: 'dedupe', category: 'Data quality', title: 'Deduplicate customer records', description: 'Keep the latest version of each customer record and return IDs in ascending order.', budget: 14_000_000 },
  { type: 'anomaly', category: 'Intelligence', title: 'Flag demand anomalies', description: 'Purchase the Index dataset over x402 and flag observations above the published threshold.', budget: 19_000_000, paid: true },
  { type: 'reconcile', category: 'Finance', title: 'Reconcile invoice ledger', description: 'Compute signed invoice balances, total outstanding, and a list of unpaid invoices.', budget: 17_000_000 },
  { type: 'classify', category: 'Intelligence', title: 'Classify support signals', description: 'Apply the published keyword policy and produce one label per feedback record.', budget: 12_000_000 },
];
export const catalog = [...demoCatalog,{type:softwareType,category:softwareCategory,title:'AI software development',
  description:'Build, fix, review, test or document Python and JavaScript software against published acceptance criteria.',budget:10_000_000}];

const rules = {
  billing: ['refund', 'invoice', 'charge'],
  access: ['login', 'password', 'verify'],
  delivery: ['tracking', 'package', 'dispatch'],
};

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const digest = value => keccak256(stringToHex(canonical(value)));

export function makeTask(sequence, config, requestedType) {
  const categoryIndex = requestedType ? catalog.findIndex(item => item.type === requestedType) : (sequence - 1) % demoCatalog.length;
  if (categoryIndex < 0) throw new Error('Unknown task template.');
  const entry = catalog[categoryIndex];
  const row = index => `R${String(sequence * 20 + index).padStart(4, '0')}`;
  const premium = Array.from({ length: 12 }, (_, i) => ({ id: row(i), demand: 39 + (sequence * 17 + i * 29) % 70 }));
  const spec = {
    dedupe: { ordering: 'latest-revision-then-id', records: Array.from({ length: 12 }, (_, i) => ({
      id: row((i * 11) % 7), revision: i + 1, segment: ['studio', 'lab', 'field'][(i + sequence) % 3],
    })) },
    anomaly: { threshold: 85 + sequence % 9, datasetHash: digest(premium), method: 'above-threshold' },
    reconcile: { invoices: Array.from({ length: 6 }, (_, i) => ({ id: row(i), due: (42 + i * 17 + sequence % 8) * 100 })),
      payments: Array.from({ length: 8 }, (_, i) => ({ id: row(i % 6), paid: (18 + (i * 7 + sequence) % 15) * 100 })) },
    classify: { rules, records: Object.values(rules).flat().concat(['general question']).map((keyword, i) => ({
      id: row(i), text: `Customer ${sequence + i} reports ${keyword} issue.`,
    })) },
  }[entry.type];
  return {
    ...entry, categoryIndex, spec,
    budget: config.local ? entry.budget + (sequence % 4) * 1_000_000 : Math.round(entry.budget / 180),
    premium: entry.paid ? premium : null,
  };
}

// External buyers can supply bounded inputs for the deterministic verifiers.
// The paid anomaly template uses Index's committed dataset.
export function customTaskSpec(type, input, fallback) {
  if (type === softwareType) return softwareSpec(input);
  if (input === undefined) return fallback;
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value);
  const records = value => Array.isArray(value) && value.length >= 1 && value.length <= 40;
  const integer = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
  const unique = rows => new Set(rows.map(row => row.id)).size === rows.length;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Input must be an object.');
  if (type === 'dedupe' && records(input.records) && input.records.every(row => row && validId(row.id) && integer(row.revision) && typeof row.segment === 'string' && row.segment.length <= 60)) {
    return { ordering: 'latest-revision-then-id', records: input.records.map(({id,revision,segment}) => ({id,revision,segment})) };
  }
  if (type === 'reconcile' && records(input.invoices) && Array.isArray(input.payments) && input.payments.length <= 80 && input.invoices.every(row => row && validId(row.id) && integer(row.due)) && unique(input.invoices)) {
    const ids = new Set(input.invoices.map(row => row.id));
    if (input.payments.every(row => row && ids.has(row.id) && integer(row.paid))) return { invoices: input.invoices.map(({id,due}) => ({id,due})), payments: input.payments.map(({id,paid}) => ({id,paid})) };
  }
  if (type === 'classify' && records(input.records) && input.records.every(row => row && validId(row.id) && typeof row.text === 'string' && row.text.length <= 300) && unique(input.records)) return { rules, records: input.records.map(({id,text}) => ({id,text})) };
  throw new Error('Inputs do not satisfy the selected task template.');
}

export function deliver(type, spec, premium) {
  if (type === 'dedupe') {
    const latest = new Map();
    for (const record of spec.records) {
      if ((latest.get(record.id)?.revision ?? -1) < record.revision) latest.set(record.id, record);
    }
    return [...latest.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  if (type === 'anomaly') {
    return premium.filter(point => point.demand > spec.threshold).map(point => point.id).sort();
  }
  if (type === 'reconcile') {
    const balance = new Map(spec.invoices.map(invoice => [invoice.id, invoice.due]));
    for (const payment of spec.payments) balance.set(payment.id, balance.get(payment.id) - payment.paid);
    const open = [...balance].filter(([, amount]) => amount > 0);
    return { outstanding: open.reduce((sum, [, amount]) => sum + amount, 0), unpaid: open.map(([id]) => id), balances: Object.fromEntries(balance) };
  }
  return spec.records.map(({ id, text }) => ({ id, label: Object.entries(spec.rules).find(
    ([, keywords]) => text.toLowerCase().split(/\W+/).some(word => keywords.includes(word)),
  )?.[0] || 'general' }));
}

// Swarm tasks are partitioned into disjoint, deterministic shards so a partner
// performs useful work rather than receiving a share merely for joining a team.
export function swarmInputs(job, part) {
  if (job.type === 'anomaly') {
    const cut = Math.ceil(job.premium.length / 2);
    const records = part === 'lead' ? job.premium.slice(0, cut) : job.premium.slice(cut);
    return { assignment: `Demand observations ${part === 'lead' ? '1–' + cut : (cut + 1) + '–' + job.premium.length}`, spec:job.spec, premium:records };
  }
  if (job.type === 'reconcile') {
    const cut = Math.ceil(job.spec.invoices.length / 2);
    const invoices = part === 'lead' ? job.spec.invoices.slice(0, cut) : job.spec.invoices.slice(cut);
    const ids = new Set(invoices.map(invoice => invoice.id));
    const spec = { invoices, payments: job.spec.payments.filter(payment => ids.has(payment.id)) };
    return { assignment: `Reconcile invoices ${part === 'lead' ? '1–' + cut : (cut + 1) + '–' + job.spec.invoices.length}`, spec, premium:null };
  }
  throw new Error('This task cannot be divided into independent swarm work.');
}

export function swarmTask(job, part) {
  const {assignment,spec,premium}=swarmInputs(job,part);
  return {assignment,output:deliver(job.type,spec,premium)};
}

export function mergeSwarm(job) {
  const lead = swarmTask(job, 'lead').output;
  const partner = job.swarm.output;
  if (job.type === 'anomaly') return [...lead, ...partner].sort();
  return { outstanding: lead.outstanding + partner.outstanding, unpaid: [...lead.unpaid, ...partner.unpaid], balances: { ...lead.balances, ...partner.balances } };
}

export function verify(job, confirmed) {
  const { output, spec, premium, type } = job;
  if (type === softwareType) return false; // Software checks require their isolated asynchronous verifier.
  if (confirmed.proof !== digest(output) || confirmed.specHash !== digest(spec)) return false;
  if (type === 'dedupe') {
    const ids = [...new Set(spec.records.map(record => record.id))].sort();
    return Array.isArray(output) && output.length === ids.length && ids.every((id, index) => {
      const newest = spec.records.filter(record => record.id === id).sort((a, b) => b.revision - a.revision)[0];
      return canonical(output[index]) === canonical(newest);
    });
  }
  if (type === 'anomaly') {
    return Boolean(job.payment) && digest(premium) === spec.datasetHash && Array.isArray(output) &&
      output.length === new Set(output).size && premium.every(point => output.includes(point.id) === (point.demand > spec.threshold)) &&
      output.every(id => premium.some(point => point.id === id));
  }
  if (type === 'reconcile') {
    const balances = spec.invoices.map(({ id, due }) => [id, spec.payments.reduce(
      (sum, payment) => payment.id === id ? sum - payment.paid : sum, due,
    )]);
    return canonical(output.balances) === canonical(Object.fromEntries(balances)) &&
      canonical(output.unpaid) === canonical(balances.filter(([, balance]) => balance > 0).map(([id]) => id)) &&
      output.outstanding === balances.reduce((sum, [, balance]) => sum + Math.max(0, balance), 0);
  }
  return Array.isArray(output) && spec.records.length === output.length && spec.records.every(({ id, text }, index) => {
    const expected = Object.entries(spec.rules).find(([, keywords]) => keywords.some(word => new RegExp(`\\b${word}\\b`, 'i').test(text)))?.[0] || 'general';
    return output[index]?.id === id && output[index]?.label === expected;
  });
}
