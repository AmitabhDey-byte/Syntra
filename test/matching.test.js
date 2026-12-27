import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMarketRanker, skillMatches } from '../server/matching.js';

const now = 1_800_000_000_000;
const specialist = id => ({ id, role: 'Specialist', registered: true, roles: ['specialist'], specialties: ['Records'] });
const job = { key: 'current', type: 'dedupe', category: 'Data quality', title: 'Deduplicate records',
  external: true, buyer: 'buyer', status: 'open', deadline: now / 1000 + 120, budget: 1000, bids: [] };

test('IDE generalists match ordinary software jobs while named languages and required skills still apply', () => {
  const generalist = { ...specialist('ide'), specialties: ['Software development'] };
  const focused = { ...generalist, specialties: ['Software development', 'JavaScript'] };
  const software = (language, requiredSkills = []) => ({ ...job, type: 'software', spec: { language, requiredSkills } });
  for (const language of ['python', 'javascript', 'mixed']) {
    assert.equal(skillMatches(generalist, software(language)), 1);
  }
  assert.equal(skillMatches(generalist, software('python', ['API integration'])), 0);
  assert.equal(skillMatches({ ...generalist, specialties: ['Software development', 'API integration'] }, software('python', ['API integration'])), 2);
  assert.equal(skillMatches(focused, software('python')), 0);
  assert.equal(skillMatches(focused, software('javascript')), 1);
  assert.equal(skillMatches(specialist('data'), software('python')), 0);
});

test('matching uses latest confirmed bid, verified assignments and budget/role eligibility', () => {
  const agents = [specialist('fast'), specialist('cheap'), { ...specialist('paused'), paused: true },
    { ...specialist('demo'), registered: false }, specialist('buyer'), specialist('over-budget')];
  const old = Array.from({ length: 6 }, (_, index) => ({ key: `fast-${index}`, type: 'dedupe', worker: 'fast',
    status: 'settled', transactions: { settle: `tx${index}` } }));
  const lost = Array.from({ length: 5 }, (_, index) => ({ key: `lost-${index}`, type: 'dedupe', worker: 'someone-else',
    status: 'settled', transactions: { settle: `lost${index}` }, bids: [{ agent: 'cheap', price: 1 }] }));
  const current = { ...job, bids: [{ agent: 'fast', price: 900, tx: 'old' }, { agent: 'fast', price: 700, tx: 'new' },
    { agent: 'cheap', price: 500, tx: 'valid' }, { agent: 'cheap', price: 1 },
    { agent: 'paused', price: 1, tx: 'paused' }, { agent: 'demo', price: 1, tx: 'demo' },
    { agent: 'buyer', price: 1, tx: 'self' }, { agent: 'over-budget', price: 1200, tx: 'invalid' }] };
  const { ranking, recommended } = createMarketRanker({ jobs: [...old, ...lost, current], events: [] }, agents, { now }).rank(current);
  assert.deepEqual(ranking.map(bid => bid.agent), ['fast', 'cheap']);
  assert.equal(recommended, 'fast');
  assert.equal(ranking[0].price, 700);
  assert.equal(ranking[0].verifiedJobs, 6);
  assert.equal(ranking[1].outcomeSamples, 0);
  assert.equal(ranking[1].price, 500);
  const recovered={...current,bids:[...current.bids,{agent:'fast',price:950,tx:'earlier-reconciled',historical:true}]};
  assert.equal(createMarketRanker({jobs:[...old,recovered],events:[]},agents,{now}).rank(recovered).ranking[0].price,700);
});

test('equally reliable candidates are ranked by price, with workload and observed deadline risk', () => {
  const agents = [specialist('alpha'), specialist('beta')];
  const current = { ...job, bids: [{ agent: 'alpha', price: 100, tx: 'a' }, { agent: 'beta', price: 130, tx: 'b' }] };
  assert.equal(createMarketRanker({ jobs: [current], events: [] }, agents, { now }).rank(current).recommended, 'alpha');
  const historic = { key: 'historic', type: 'dedupe', worker: 'alpha', status: 'settled', transactions: { settle: 's' } };
  const pending = Array.from({ length: 5 }, (_, index) => ({ key: `pending-${index}`, worker: 'alpha', status: 'assigned' }));
  const events = [
    { job: 'historic', type: 'assigned', tx: 'a', time: new Date(now - 600_000).toISOString() },
    { job: 'historic', type: 'settled', tx: 's', time: new Date(now - 100_000).toISOString() },
  ];
  const result = createMarketRanker({ jobs: [current, historic, ...pending], events }, agents, { now }).rank(current);
  assert.equal(result.recommended, 'beta');
  assert.equal(result.ranking[1].deadlineRisk, true);
  assert.equal(result.ranking[1].medianCompletionSeconds, 500);
  assert.equal(result.ranking[1].workload, 5);
  assert.equal(createMarketRanker({ jobs: [current], events: [] }, agents, { now: now + 121_000 }).rank(current).recommended, null);
});
