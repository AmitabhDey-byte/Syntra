const negotiationTypes = new Set(['posted', 'bid', 'counter', 'assigned', 'swarm-offered', 'swarm-accepted', 'swarm-proof']);

export function negotiationView(job, events) {
  const related = events.filter(event => event.job === job.key && negotiationTypes.has(event.type));
  const offers = [...new Map(job.bids.map(bid => [bid.agent, bid])).values()];
  const prices = offers.map(bid => bid.price);
  const best = prices.length ? Math.min(...prices) : null;
  const highest = prices.length ? Math.max(...prices) : null;
  const opening = job.bids.length ? Math.min(...job.bids.filter(bid => !bid.counter).map(bid => bid.price)) : null;
  const assignment = related.find(event => event.type === 'assigned');
  return {
    job: job.key, number: job.number, title: job.title, status: job.status, buyer: job.buyer, worker: job.worker,
    budget: job.budget, agreedPrice: job.price, bestBid: best, spread: highest === null ? null : highest - best,
    openingBest: Number.isFinite(opening) ? opening : null,
    priceImprovement: Number.isFinite(opening) && best !== null ? Math.max(0, opening - best) : null,
    offers: offers.length, bidCount: job.bids.length, counterCount: job.bids.filter(bid => bid.counter).length,
    ranking: assignment?.ranking || [],
    recommended: assignment?.recommended || assignment?.ranking?.[0]?.agent || null,
    selectionPolicy: assignment?.selectionPolicy || null,
    decisionMode: assignment ? (assignment.externalDecision ? 'independent-wallet' : 'engine-ranking') : null,
    messages: related.map(event => ({
      id: event.id, speaker: event.actor, recipient: event.to || (event.actor === job.buyer ? job.worker : job.buyer),
      kind: event.type, text: event.message, quote: event.amount ?? null, rationale: event.decision || null,
      tx: event.tx, block: event.block, time: event.time,
    })),
  };
}

// Convert confirmed market history into directed relationships for both a 3D
// map and any accessible table rendering. Transfer values and bid quotes are
// kept separate so the graph never treats an offer as actual token movement.
export function economyGraph(state, agents, accounts, escrowAddress) {
  const known = new Map(agents.map(agent => [agent.id, agent]));
  const nodes = agents.map(agent => ({ id: agent.id, label: agent.name, role: agent.role,
    wallet: accounts[agent.id].address, balance: state.wallets[agent.id] ?? null }));
  nodes.push({ id: 'escrow', label: 'Escrow', role: 'Contract', wallet: escrowAddress, balance: null });
  const jobs = new Map(state.jobs.map(job => [job.key, job]));
  const relationships = new Map();
  const recent = [];
  const add = (event, from, to, kind, transfer = 0, quote = 0) => {
    if (!from || !to || (from !== 'escrow' && !known.has(from)) || (to !== 'escrow' && !known.has(to))) return;
    const id = `${from}:${to}:${kind}`;
    const edge = relationships.get(id) || { id, source: from, target: to, kind, count: 0, transferred: 0, quoted: 0 };
    edge.count += 1; edge.transferred += transfer; edge.quoted += quote;
    edge.lastEvent = event.id; edge.lastAt = event.time; edge.lastTx = event.tx;
    relationships.set(id, edge);
    recent.push({ id: `${event.id}:${kind}:${from}:${to}`, eventId: event.id, source: from, target: to, kind,
      transferred: transfer, quote, job: event.job, tx: event.tx, time: event.time });
    if (recent.length > 160) recent.shift();
  };
  for (const event of state.events) {
    if (!event.tx) continue;
    const job = jobs.get(event.job);
    if (!job) continue;
    const amount = event.amount || 0;
    switch (event.type) {
      case 'milestone-funded': add(event,job.buyer,'escrow','funding',amount);break;
      case 'posted': if(!job.projectId)add(event, job.buyer, 'escrow', 'funding', amount); break;
      case 'bid': case 'counter': add(event, event.actor, job.buyer, 'negotiation', 0, amount); break;
      case 'assigned':
        add(event, job.buyer, job.worker, 'assignment', 0, amount);
        if (job.budget > amount) add(event, 'escrow', job.buyer, 'budget-return', job.budget - amount);
        break;
      case 'x402': add(event, event.from || job.worker, event.to || 'index', 'data-payment', amount); break;
      case 'swarm-offered': add(event, event.from, event.to, 'subcontract-offer', 0, amount); break;
      case 'swarm-accepted': add(event, event.from, event.to, 'subcontract-acceptance', 0, amount); break;
      case 'swarm-proof': add(event, event.actor, job.worker, 'subtask-proof'); break;
      case 'submitted': add(event, job.worker, 'vera', 'work-proof'); break;
      case 'settled':
        if(!job.arbitrated)add(event, 'vera', job.worker, 'verification');
        if (event.split) {
          add(event, 'escrow', event.split.lead, 'payout', event.split.leadAmount);
          add(event, 'escrow', event.split.partner, 'swarm-payout', event.split.partnerAmount);
        } else add(event, 'escrow', job.worker, 'payout', amount);
        if(event.buyerRefund)add(event,'escrow',job.buyer,'refund',event.buyerRefund);
        break;
      case 'refunded': add(event, 'escrow', job.buyer, 'refund', amount); break;
    }
  }
  return { revision: state.seq, nodes, edges: [...relationships.values()], recentFlows: recent.reverse() };
}
