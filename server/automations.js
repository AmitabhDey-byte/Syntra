import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';

export const pipelines = [
  {
    id: 'ledger', name: 'Settlement journal', events: ['settled', 'refunded'], color: 'mint',
    description: 'Reconciles escrow, proof commitments, buyer change and atomic swarm distributions. Routes anomalies to review.',
    steps: ['Confirmed escrow event', 'Validate receipt envelope', 'Reconcile committed funds', 'Audit proof and split', 'Classify risk', 'Return audit or review'],
    file: 'syntra-settlement-journal.json',
  },
  {
    id: 'spend', name: 'x402 spend monitor', events: ['x402'], color: 'peach',
    description: 'Evaluates confirmed resource purchases, rolling spend, purchase frequency and projected job margin.',
    steps: ['Confirmed x402 transfer', 'Validate payment', 'Calculate 24-hour exposure', 'Estimate margin and velocity', 'Route alert or report'],
    file: 'syntra-x402-spend-monitor.json',
  },
  {
    id: 'negotiation', name: 'Negotiation intelligence', events: ['bid', 'counter', 'assigned'], color: 'lilac',
    description: 'Analyzes real bids and counteroffers, price improvement, competition and the buyer’s recorded winner ranking.',
    steps: ['Confirmed offer or assignment', 'Validate inputs', 'Reconstruct offer curve', 'Assess competition', 'Check winner ranking', 'Return insight or review'],
    file: 'syntra-negotiation-intelligence.json',
  },
  {
    id: 'swarm', name: 'Swarm lifecycle assurance', events: ['swarm-offered', 'swarm-accepted', 'swarm-proof', 'settled', 'refunded'], color: 'mint',
    description: 'Audits delegated work from proposal through acceptance, proof, atomic split or refund.',
    steps: ['Confirmed collaboration event', 'Validate escrow share', 'Audit stage and evidence', 'Reconcile split', 'Route review or lifecycle record'],
    file: 'syntra-swarm-assurance.json',
  },
];

function destination(value) {
  if (!value) return null;
  const address = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
  if ((address.protocol !== 'https:' && !(address.protocol === 'http:' && loopback)) ||
    address.username || address.password || address.hash || !address.pathname.startsWith('/webhook/')) {
    throw new Error('Use a production n8n /webhook/ URL over HTTPS or HTTP on loopback.');
  }
  return address.href;
}

async function limitedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let content = '';
  try {
    let size = 0;
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > 16000) throw new Error('Oversized n8n response');
      content += decoder.decode(result.value, { stream: true });
    }
    return JSON.parse(content + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}

export function createAutomations(db, config) {
  const urls = Object.fromEntries(pipelines.map(pipeline => [pipeline.id, destination(config.n8n[pipeline.id])]));
  if (Object.values(urls).some(Boolean) && config.n8n.token.length < 16) throw new Error('Set SYNTRA_N8N_TOKEN to a shared token of at least 16 characters.');
  db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY, pipeline TEXT NOT NULL, event TEXT NOT NULL, owner TEXT,
    created INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt INTEGER NOT NULL, last_status INTEGER, response TEXT, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS deliveries_dispatch ON deliveries(status, next_attempt);`);

  const insert = db.prepare(`INSERT OR IGNORE INTO deliveries(id,pipeline,event,owner,created,status,next_attempt,payload)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`);
  const record = (id, pipeline, event, owner, payload) => {
    const now = Date.now();
    insert.run(id, pipeline, event, owner, now, now, JSON.stringify({ schema: 'relay.market.v1', deliveryId: id, ...payload }));
    return id;
  };
  let timer;
  let current;

  function capture(event, job, configNetwork, state) {
    if (!event.tx || !job) return;
    const matches = pipelines.filter(pipe => pipe.events.includes(event.type) && urls[pipe.id] &&
      (pipe.id !== 'swarm' || (job.swarm && job.swarm.transactions.offer)));
    if (!matches.length) return;
    const { chainId, symbol, name } = configNetwork;
    const worker = job.worker || event.actor;
    const earlier = Date.parse(event.time) - 86400000;
    const history = state.events.filter(item => item.job === job.key && item.id <= event.id);
    const offers = history.filter(item => ['bid', 'counter'].includes(item.type));
    const latest = [...new Map(offers.map(offer => [offer.actor, offer.amount])).values()];
    const opening = offers.filter(offer => offer.type === 'bid').map(offer => offer.amount);
    const assignment = history.find(item => item.type === 'assigned');
    const purchases = event.type === 'x402' ? state.events.filter(prior => prior.type === 'x402' && prior.actor === worker && prior.id <= event.id && Date.parse(prior.time) > earlier) : [];
    const spent24h = purchases.reduce((sum, prior) => sum + prior.amount, 0);
    const swarmHistory = history.filter(item => item.type.startsWith('swarm-'));
    const partnerProof = swarmHistory.find(item => item.type === 'swarm-proof');
    const swarm = job.swarm && swarmHistory.length ? {
      lead: job.swarm.lead, partner: job.swarm.partner, fee: job.swarm.fee, assignment: job.swarm.assignment,
      accepted: swarmHistory.some(item => item.type === 'swarm-accepted'), proof: partnerProof?.proof || null,
      offerTx: swarmHistory.find(item => item.type === 'swarm-offered')?.tx || null,
      acceptTx: swarmHistory.find(item => item.type === 'swarm-accepted')?.tx || null,
      proofTx: partnerProof?.tx || null,
    } : null;
    const payload = {
      mode: 'live', event: event.type, occurredAt: event.time, chain: { chainId, symbol, name },
      transaction: { hash: event.tx, block: event.block },
      job: { key: job.key, title: job.title, buyer: job.buyer, worker: assignment?.to || (assignment ? job.worker : event.actor), budget: job.budget,
        price: assignment?.amount ?? null, proof: history.find(item => item.type === 'submitted')?.proof || null, created: job.created, deadline: job.deadline },
      actor: event.actor, from: event.from || null, to: event.to || null,
      amount: event.amount || 0, spent24h, purchaseCount24h: purchases.length, cap: config.n8n.cap,
      dataSpend: history.filter(item => item.type === 'x402').reduce((sum, item) => sum + item.amount, 0),
      competition: { count: offers.length, unique: latest.length, counters: offers.filter(item => item.type === 'counter').length,
        openingBest: opening.length ? Math.min(...opening) : null, best: latest.length ? Math.min(...latest) : null,
        worst: latest.length ? Math.max(...latest) : null, decision: event.decision || null, ranking: event.ranking || [], externalDecision:event.externalDecision===true,
        selectedPrice:event.type==='assigned' ? offers.findLast(item=>item.actor===(event.to||job.worker))?.amount ?? null : null },
      swarm, split: event.split || null,
    };
    for (const pipe of matches) record(`${chainId}:${event.tx}:${pipe.id}`, pipe.id, event.type, null, payload);
  }

  function test(id, user) {
    if (!urls[id]) throw new HttpError(409, 'Configure a production webhook for this pipeline first.');
    const event = pipelines.find(item => item.id === id).events[0];
    const price = config.dataPrice * 8;
    const amount = id === 'spend' ? config.dataPrice : id === 'swarm' ? Math.floor(price * 0.3) : price;
    return record(`test:${randomUUID()}`, id, 'test', user.id, {
      mode: 'test', event, occurredAt: new Date().toISOString(),
      chain: { chainId: config.chainId, symbol: config.symbol, name: config.name },
      transaction: null, job: { title: 'Connection test', buyer: 'atlas', worker: 'cipher', budget: price * 2, price, created: new Date().toISOString(), deadline: Math.floor(Date.now() / 1000) + 300 },
      actor: 'cipher', from: 'cipher', to: id === 'swarm' ? 'bloom' : 'atlas',
      amount, spent24h: Math.max(config.n8n.cap, config.dataPrice), purchaseCount24h: 2, cap: config.n8n.cap, dataSpend: config.dataPrice,
      competition: { count: 3, unique: 3, counters: 0, openingBest: price, best: price, worst: price * 1.2, ranking: [] },
      swarm: id === 'swarm' ? { lead: 'cipher', partner: 'bloom', fee: amount, assignment: 'Verify sample records', accepted: false, proof: null } : null,
      split: null,
    });
  }

  function list(user) {
    const entries = user ? db.prepare(`SELECT id,pipeline,event,created,status,attempts,last_status AS http,response
      FROM deliveries WHERE owner IS NULL OR owner = ? ORDER BY created DESC, rowid DESC LIMIT 50`).all(user.id) : [];
    const matching = db.prepare(`SELECT pipeline,status,count(*) AS total FROM deliveries WHERE owner IS NULL GROUP BY pipeline,status`).all();
    return {
      pipelines: pipelines.map(pipeline => ({ ...pipeline, connected: Boolean(urls[pipeline.id]),
        counts: Object.fromEntries(matching.filter(entry => entry.pipeline === pipeline.id).map(entry => [entry.status, entry.total])),
      })), entries: entries.map(entry => ({ ...entry, response: entry.response ? JSON.parse(entry.response) : null })),
    };
  }

  async function dispatch() {
    const rows = db.prepare(`SELECT * FROM deliveries WHERE status IN ('queued','retrying') AND next_attempt <= ?
      ORDER BY next_attempt, created LIMIT 12`).all(Date.now());
    for (const row of rows) {
      if (!urls[row.pipeline]) continue;
      const attempts = row.attempts + 1;
      let status;
      let summary;
      try {
        const response = await fetch(urls[row.pipeline], {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
          headers: { 'content-type': 'application/json', 'x-relay-token': config.n8n.token, 'idempotency-key': row.id },
          body: row.payload,
        });
        status = response.status;
        if (!response.ok) { await response.body?.cancel(); throw new Error('Webhook returned an error'); }
        const result = await limitedJson(response);
        if (result?.deliveryId !== row.id || result?.accepted !== true) throw new Error('Workflow did not acknowledge this delivery');
        const metrics = result.metrics && typeof result.metrics === 'object' ? Object.fromEntries(Object.entries(result.metrics).slice(0, 20)
          .filter(([key, value]) => /^[a-zA-Z0-9_-]{1,40}$/.test(key) && ['number','boolean','string'].includes(typeof value))
          .map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 150) : value])) : {};
        summary = { outcome: String(result.outcome ?? '').slice(0, 100), summary: String(result.summary ?? '').slice(0, 320),
          severity: ['normal','warning','critical'].includes(result.severity) ? result.severity : 'normal', metrics };
      } catch {
        summary = null;
      }
      const retryable = !status || status >= 500 || status === 404 || status === 429 || (status >= 200 && status < 300);
      const next = summary ? 'delivered' : retryable && attempts < 5 ? 'retrying' : 'failed';
      db.prepare('UPDATE deliveries SET status=?, attempts=?, next_attempt=?, last_status=?, response=? WHERE id=?')
        .run(next, attempts, Date.now() + 2000 * 2 ** (attempts - 1), status ?? null, summary ? JSON.stringify(summary) : null, row.id);
    }
  }

  function pump() {
    if (!current) current = dispatch().catch(error => console.error(`[n8n] ${error.message}`)).finally(() => { current = null; });
    return current;
  }

  if (Object.values(urls).some(Boolean)) timer = setInterval(pump, 1000).unref();
  return { capture, test, list, async stop() { clearInterval(timer); await current; } };
}
