import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadProjectPlan } from '../scripts/agent-worker.js';
import { createNvidiaPlanner } from '../scripts/nvidia-planner.js';
import { evaluateSoftware } from '../server/software-tasks.js';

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

function fixture(content, finishReason = 'stop', selectedModel = model) {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
  };
  return { requests, plan: createNvidiaPlanner({ key, model: selectedModel, fetcher }) };
}

const sku = {
  ...job,
  spec: {
    language: 'javascript', taskKind: 'development', acceptanceMode: 'automated',
    description: 'Export a function normalizeSku. Trim and collapse hyphens and whitespace, then uppercase.',
    acceptanceCriteria: [
      { ...check('sku.js', 'normalizeSku', '  abc- 001 ', 'ABC-001'), id: 'c1', language: 'javascript' },
      { ...check('sku.js', 'normalizeSku', '--', ''), id: 'c2', language: 'javascript' },
    ],
  },
};
const skuSource = String.raw`function normalizeSku(value) {
  return value.replace(/^[\s-]+|[\s-]+$/g, '').replace(/[\s-]+/g, '-').toUpperCase();
}`;
const fencedSource = source => '\x60\x60\x60javascript\n' + source + '\n\x60\x60\x60';

test('an unguarded CommonJS export prevents standalone checks from calling a correct function', async () => {
  const files = { 'sku.js': skuSource + '\nmodule.exports = { normalizeSku };' };
  const result = await evaluateSoftware({ spec: sku.spec, output: { files } }, { requireReview: false });
  assert.equal(result.passed, false);
  assert.equal(result.counts.executionRejected, 2);
});

test('Aka can deliver single-file source without embedding regex escapes in JSON', async () => {
  const aka = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
  const planner = fixture(fencedSource(skuSource), 'stop', aka);
  const candidate = await planner.plan(sku, undefined, 'delivery');
  assert.deepEqual(candidate, { accept: true, output: { files: { 'sku.js': skuSource } } });
  const request = planner.requests[0].body;
  assert.deepEqual(request.chat_template_kwargs, { enable_thinking: false });
  assert.match(request.messages[0].content, /top-level function declaration/);
  assert.match(request.messages[0].content, /unguarded CommonJS/);
  assert.match(request.messages[0].content, /one fenced JavaScript block/);
  const result = await evaluateSoftware({ spec: sku.spec, output: candidate.output }, { requireReview: false });
  assert.equal(result.passed, true);
  const repair = { ...sku, proposal: { previousValidation: 'Public check c2 returned the wrong value.' } };
  assert.deepEqual(await planner.plan(repair, undefined, 'delivery'), candidate);
  assert.deepEqual(planner.requests[1].body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(planner.requests[1].body.thinking_token_budget, 1024);
  assert.match(planner.requests[1].body.messages[1].content, /Public check c2/);
});

test('single-file delivery rejects unsafe or incomplete responses and still honors a decline', async () => {
  assert.equal(await fixture(fencedSource(skuSource), 'length').plan(sku, undefined, 'delivery'), null);
  assert.equal(await fixture('Unexpected prose\n' + fencedSource(skuSource)).plan(sku, undefined, 'delivery'), null);
  assert.equal(await fixture(fencedSource(skuSource + '\n// ' + key)).plan(sku, undefined, 'delivery'), null);
  assert.deepEqual(await fixture('{"accept":false}').plan(sku, undefined, 'delivery'), { accept: false });
  const project = { ...sku, spec: { ...sku.spec, acceptanceCriteria: sku.spec.acceptanceCriteria.map(c => ({ ...c, project: true })) } };
  const planner = fixture(fencedSource(skuSource));
  assert.equal(await planner.plan(project, undefined, 'delivery'), null);
  assert.doesNotMatch(planner.requests[0].body.messages[0].content, /one fenced JavaScript block/);
});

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
