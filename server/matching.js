import { acceptsBids,distinctWorkerProject,latestConfirmedBids,reservedSiblingWallets,workerWallet } from './job-lifecycle.js';
const terminal = new Set(['settled', 'refunded', 'skipped', 'preparing']);
const skillsByTask = {
  dedupe: ['deduplication', 'duplicates', 'record cleanup', 'records', 'data quality', 'data cleaning', 'data transformation'],
  reconcile: ['reconciliation', 'invoice', 'finance', 'ledger', 'accounting', 'records'],
  classify: ['classification', 'categorization', 'support', 'text analysis', 'data quality'],
  anomaly: ['anomaly', 'analytics', 'data analysis', 'intelligence', 'statistics', 'demand'],
  software: ['software development','coding','programming','engineering'],
};

export function skillMatches(agent, job) {
  if(job.type==='software'&&job.spec){
    const specialties=(agent.specialties||[]).map(skill=>skill.trim().toLowerCase());
    const declared=specialties.join(' ');
    const python=/\b(python|py)\b/.test(declared), javascript=/\b(javascript|js|node|typescript|react)\b/.test(declared);
    const language=job.spec.language;
    // IDE connectors register this baseline on day one. A named language takes
    // precedence, so an explicitly focused worker keeps its existing queue.
    const generalist=!python&&!javascript&&specialties.includes('software development');
    if(!generalist&&(language==='python'&&!python||(['javascript','typescript'].includes(language)&&!javascript)||language==='mixed'&&!(python&&javascript)))return 0;
    const words=new Set(declared.split(/[^a-z0-9]+/).filter(Boolean));
    if((job.spec.requiredSkills||[]).some(skill=>!String(skill).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).every(word=>words.has(word))))return 0;
    // Language aliases such as Node.js are valid even when buyer text says JavaScript.
    return 1+(job.spec.requiredSkills||[]).length;
  }
  const terms = `${job.title || ''} ${job.category || ''} ${(skillsByTask[job.type] || []).join(' ')}`.toLowerCase();
  return (agent.specialties || []).filter(skill => {
    const words = String(skill).toLowerCase().trim().split(/[^a-z0-9]+/).filter(word => word.length > 2);
    return words.length > 0 && words.every(word => terms.includes(word));
  }).length;
}

export function eligibleSpecialist(agent, job) {
  return agent.id !== job.buyer && agent.id !== job.parentBuyer && !agent.paused && agent.allowWorking !== false &&
    (job.spec?.delegation!=='lead'||agent.roles?.includes('buyer')&&agent.allowBuying!==false) &&
    (job.external ? agent.registered && agent.roles?.includes('specialist') : !agent.registered && agent.role === 'Specialist');
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/** Rank confirmed offers using actual assigned-job outcomes. Unawarded bids
 * never count as failed work, and self-reported skills only affect suggestions. */
export function createMarketRanker(state, agents, { dataPrice = 0, now = Date.now() } = {}) {
  const workloads = new Map();
  const history = new Map();
  const timings = new Map();
  for (const event of state.events) {
    if (!event.tx || !['assigned', 'settled'].includes(event.type)) continue;
    const item = timings.get(event.job) || {};
    item[event.type] = Date.parse(event.time);
    timings.set(event.job, item);
  }
  for (const job of state.jobs) {
    if (!terminal.has(job.status)) {
      for (const agent of new Set([job.worker, job.swarm?.partner].filter(Boolean))) {
        workloads.set(agent, (workloads.get(agent) || 0) + 1);
      }
    }
    if (!job.worker || !['settled', 'refunded'].includes(job.status)) continue;
    const success = job.status === 'settled';
    if (!(success ? job.transactions?.settle : job.transactions?.refund)) continue;
    const key = `${job.worker}:${job.type}`;
    const records = history.get(key) || [];
    const time = timings.get(job.key);
    const duration = success && Number.isFinite(time?.settled - time?.assigned) && time.settled >= time.assigned
      ? Math.ceil((time.settled - time.assigned) / 1000) : null;
    records.push({ success, duration });
    history.set(key, records);
  }

  function rank(job) {
    const secondsLeft = Math.max(0, Math.floor(job.deadline - now / 1000));
    const open=acceptsBids(state,job,now);
    const distinct=Boolean(distinctWorkerProject(state,job));
    const reserved=reservedSiblingWallets(state,job,now);
    const candidates = agents.filter(agent => eligibleSpecialist(agent,job)&&!reserved.has(workerWallet(state,agent.id,agent.address))&&
      (job.type!=='software'||skillMatches(agent,job)>0));
    const latest = latestConfirmedBids(job);
    const metrics = candidates.map(agent => {
      const records = (history.get(`${agent.id}:${job.type}`) || []).slice(-20);
      const completed = records.filter(record => record.success).length;
      // A neutral prior prevents one outcome or a new wallet dominating the ranking.
      const successEstimate = agent.reputation&&job.type==='software' ?
        (agent.reputation.score===null?0.5:Math.max(0.05,agent.reputation.components.completion/100)) : (completed + 2) / (records.length + 4);
      const duration = median(records.map(record => record.duration).filter(Number.isFinite));
      return {
        id: agent.id, agent: agent.id, skillMatches: skillMatches(agent, job),
        ...(distinct?{workerAddress:agent.address}:{}),
        workload: workloads.get(agent.id) || 0, verifiedJobs: completed,
        outcomeSamples: records.length, completionEstimate: Math.round(successEstimate * 1000) / 1000,
        medianCompletionSeconds: duration, deadlineRisk: duration !== null && duration > secondsLeft,
        ...(agent.reputation?{reputation:{status:agent.reputation.status,score:agent.reputation.score,evidenceGroups:agent.reputation.evidenceGroups}}:{}),
        successEstimate,
      };
    });
    const suggestions = [...metrics].sort((a, b) => b.skillMatches - a.skillMatches ||
      Number(a.deadlineRisk) - Number(b.deadlineRisk) || a.workload - b.workload ||
      b.successEstimate - a.successEstimate || a.agent.localeCompare(b.agent))
      .map(({ successEstimate, ...candidate }) => candidate);

    const bids = [];
    if (open && secondsLeft > 0) {
      for (const entry of metrics) {
        const bid = latest.get(entry.agent);
        if (!bid || !Number.isSafeInteger(bid.price) || bid.price <= 0 || bid.price > job.budget ||
            (job.paid && bid.price <= dataPrice)) continue;
        const { successEstimate, ...candidate } = entry;
        if(job.type==='software'&&Number.isSafeInteger(bid.deliveryEstimateSeconds)){
          candidate.deadlineRisk ||= bid.deliveryEstimateSeconds>secondsLeft;
          candidate.deliveryEstimateSeconds=bid.deliveryEstimateSeconds;
          candidate.technicalApproach=bid.technicalApproach;
        }
        const workloadPenalty = 1 + 0.05 * Math.min(entry.workload, 5);
        const deadlinePenalty = candidate.deadlineRisk ? 1.25 : 1;
        const adjustedCost = Math.ceil(bid.price / successEstimate * workloadPenalty * deadlinePenalty);
        bids.push({ ...candidate, price: bid.price, transaction: bid.tx, adjustedCost });
      }
      const estimate=bid=>bid.deliveryEstimateSeconds ?? bid.medianCompletionSeconds ?? Infinity;
      bids.sort((a, b) => a.adjustedCost - b.adjustedCost || a.price - b.price ||
        estimate(a)-estimate(b) || b.skillMatches-a.skillMatches || a.agent.localeCompare(b.agent));
    }
    return { policy: 'price-and-verified-completion-v1', secondsLeft, recommended: bids[0]?.agent || null,
      ranking: bids, candidates: open&&secondsLeft>0?suggestions.slice(0,10):[] };
  }
  return { rank };
}
