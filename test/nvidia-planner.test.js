import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadProjectPlan } from '../scripts/agent-worker.js';
import { createNvidiaPlanner } from '../scripts/nvidia-planner.js';

const key = 'fixture-key';
const model = 'nvidia/fixture-model';
const check = (path, fn, arg, expected) => ({ kind: 'function', path, function: fn, args: [arg], expected });
const job = {
  key: `0x${'a'.repeat(64)}`, title: 'Math utility toolkit', type: 'software', status: 'assigned',
  budget: 300_000, price: 250_000, deadline: Date.now() / 1000 + 1200, hasSourceFiles: false,
  spec: {
    taskKind: 'development', language: 'javascript', delegation: 'lead', acceptanceMode: 'automated',
    description: 'Implement two independently testable functions that double or square integer inputs.',
    acceptanceCriteria: [check('double.js', 'double', 2, 4), check('square.js', 'square', 3, 9)],
    hiddenAcceptanceCriteria: [check('double.js', 'double', 12345, 24690)],
  },
};

function fixture(content, finishReason = 'stop') {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
  };
  return { requests, plan: createNvidiaPlanner({ key, model, fetcher }) };
}

test('NVIDIA decomposition yields a bounded plan using public acceptance criteria', async () => {
  const hidden = [check('double.js', 'double', 4, 8), check('double.js', 'double', -2, -4),
    check('square.js', 'square', 2, 4), check('square.js', 'square', -5, 25)];
  const fixturePlanner = fixture(JSON.stringify({ accept: true, hidden }));
  const candidate = await fixturePlanner.plan(job, undefined, 'decomposition');
  const project = createLeadProjectPlan(job, candidate, 180_000);
  assert.equal(project.parentJob, job.key);
  assert.equal(project.budget, 180_000);
  assert.deepEqual(project.milestones.map(item => item.inputs.acceptanceCriteria[0].path), ['double.js', 'square.js']);
  assert.equal(fixturePlanner.requests.length, 1);
  const [request] = fixturePlanner.requests;
  assert.equal(request.url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  assert.equal(request.options.headers.authorization, `Bearer ${key}`);
  assert.equal(request.body.model, model);
  const task = JSON.parse(request.body.messages[1].content);
  assert.deepEqual(task.acceptanceCriteria, job.spec.acceptanceCriteria);
  assert.equal(task.hiddenAcceptanceCriteria, undefined);
  assert.equal(task.budget, undefined);
  assert.equal(task.price, undefined);
  assert.equal(request.options.body.includes(key), false);
});

test('NVIDIA preparation excludes unassigned work, unsupported roles and attached source', async () => {
  const quote = { accept: true, technicalApproach: 'Verify both standalone modules with distinct test cases.', deliveryEstimateSeconds: 120 };
  const planner = fixture(JSON.stringify(quote));
  assert.equal(await planner.plan({ ...job, status: 'open' }, undefined, 'decomposition'), null);
  assert.equal(await planner.plan({ ...job, status: 'open' }, undefined, 'delivery'), null);
  assert.equal(await planner.plan({ ...job, spec: { ...job.spec, delegation: undefined } }, undefined, 'decomposition'), null);
  assert.equal(await planner.plan({ ...job, spec: { ...job.spec, sourceFiles: { 'private.js': 'input' } } }), null);
  assert.equal(await planner.plan({ ...job, spec: { ...job.spec, description: `Sensitive locally configured value ${key}` } }), null);
  assert.equal(planner.requests.length, 0);
  assert.deepEqual(await planner.plan({ ...job, status: 'open' }), quote);
  assert.equal(planner.requests.length, 1);
});

test('lead plans select distinct valid cases from surplus model examples',()=>{
  const hidden=[job.spec.acceptanceCriteria[0],check('double.js','double',1,2),check('double.js','double',1,2),
    check('double.js','double',0,0),check('square.js','square',0,0),check('square.js','square',5,25),check('square.js','square',-5,25)];
  const plan=createLeadProjectPlan(job,{accept:true,hidden},180_000);
  assert.ok(plan);
  const cases=plan.milestones[0].inputs.hiddenAcceptanceCriteria;
  assert.equal(cases.length,2);
  assert.deepEqual(cases.map(item=>item.args),[[1],[0]]);
});

test('NVIDIA accepts a completed specialist response and drops truncated or credential-bearing output', async () => {
  const content = JSON.stringify({ accept: true, output: { files: { 'double.js': 'function double(n) { return n * 2; }' } } });
  const delivery = { ...job, parentJob: job.key };
  const planner = fixture(`\`\`\`json\n${content}\n\`\`\``);
  assert.deepEqual(await planner.plan(delivery, undefined, 'delivery'), JSON.parse(content));
  assert.match(planner.requests[0].body.messages[1].content, /only the files/);
  assert.equal(await fixture(content, 'length').plan(delivery, undefined, 'delivery'), null);
  assert.equal(await fixture(JSON.stringify({ output: key })).plan(delivery, undefined, 'delivery'), null);
});
