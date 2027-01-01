import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evidenceCases, financialEvidence } from '../src/judge/evidence.js';
import { verifyVerificationReport } from '../server/vera-reports.js';
import swarm from '../docs/evidence/x402-testnet-funding.json' with { type: 'json' };
import solo from '../docs/evidence/aka-autonomous-testnet-job.json' with { type: 'json' };

test('judge replay exposes recorded Testnet receipts and only public source links', () => {
  assert.deepEqual(evidenceCases.map(item => item.id), ['swarm', 'protection', 'delivery']);
  assert.ok(evidenceCases.every(item => item.steps.length === 4));
  for (const item of evidenceCases) for (const step of item.steps) for (const entry of step.links) {
    const url = new URL(entry.href);
    assert.equal(url.protocol, 'https:');
    assert.ok(['stellar.expert', 'github.com'].includes(url.hostname));
    if (url.hostname === 'stellar.expert') assert.match(url.pathname, /^\/explorer\/testnet\/tx\/[0-9a-f]{64}$/);
  }
  assert.equal(swarm.children[0].submissionLedger, swarm.children[1].submissionLedger);
  assert.notEqual(swarm.children[0].worker, swarm.children[1].worker);
  assert.equal(swarm.held, 0);
  assert.equal(solo.execution.deliveryAttempts, 1);
  assert.equal(solo.verificationReport.report.evaluation.counts.passed, 6);
});

test('financial protection uses two signed reports from the same funded job and the corrected proof alone settled', () => {
  const { failed, corrected } = financialEvidence;
  assert.ok(verifyVerificationReport(failed, failed.signer));
  assert.ok(verifyVerificationReport(corrected.verificationReport, corrected.verificationReport.signer));
  assert.equal(failed.report.jobId, corrected.id);
  assert.equal(failed.report.status, 'FAILED');
  assert.equal(failed.report.phase, 'preflight');
  assert.notEqual(failed.report.artifactHash, corrected.proof);
  assert.equal(corrected.proof, corrected.verificationReport.report.artifactHash);
  assert.equal(corrected.verificationReport.report.status, 'PASSED');
  assert.equal(corrected.payout, corrected.price);
  assert.equal(corrected.status, 'settled');
  assert.ok(failed.report.timestamp < corrected.verificationReport.report.timestamp);
  const protection = evidenceCases.find(item => item.id === 'protection');
  assert.equal(protection.steps[1].value, '0.000 USDC');
  assert.equal(protection.steps[3].value, '0.042 USDC');
  assert.ok(protection.steps[3].links.some(entry => entry.href.endsWith(corrected.transactions.settle.slice(2))));
});

test('Judge Mode is a dedicated static page and workspace rewrites remain protected by their existing routes', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.equal(config.rewrites.find(rule => rule.source === '/judge').destination, '/judge.html');
  assert.equal(config.rewrites.find(rule => rule.source === '/jobs').destination, '/console.html');
  const entry = readFileSync(new URL('../judge.html', import.meta.url), 'utf8');
  assert.match(entry, /\/src\/judge\/JudgeMode\.jsx/);
  const component = readFileSync(new URL('../src/judge/JudgeMode.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(component, /\bfetch\s*\(|\/api\/|\/mcp\b|localStorage|sessionStorage/);
});
