import test from 'node:test';
import assert from 'node:assert/strict';
import { marketContext, legacyRecordLink, legacyMarketOrigin, publicMarketOrigin } from '../src/market-context.js';

test('hosted Trust V2 links directly to the earlier market while reporting funding state', () => {
  const live = marketContext({ trustVersion: 2, newJobs: true, canary: false }, publicMarketOrigin);
  assert.equal(live.status, 'New jobs open');
  assert.equal(live.archive, `${legacyMarketOrigin}/jobs`);
  assert.equal(live.destination, null);

  const staging = marketContext({ trustVersion: 2, newJobs: false, canary: true }, 'https://syntra-trust-v2-canary.onrender.com');
  assert.equal(staging.title, 'Trust V2 · Restricted Testnet market');
  assert.equal(staging.status, 'New funding paused');
});

test('the paused original market points back to the current public site without losing job history', () => {
  const legacy = marketContext({ trustVersion: 1, newJobs: false }, legacyMarketOrigin);
  assert.equal(legacy.destination, `${publicMarketOrigin}/arena`);
  assert.equal(legacy.archive, null);
  assert.equal(marketContext({ trustVersion: 1, newJobs: false }, publicMarketOrigin).destination, null);
});

test('saved legacy job and receipt links preserve their exact record paths', () => {
  const network = { trustVersion: 2 };
  const key = `0x${'a'.repeat(64)}`;
  for (const path of [`/jobs/${key}`, `/ledger/${key}`]) {
    assert.equal(legacyRecordLink(network, publicMarketOrigin, path), `${legacyMarketOrigin}${path}`);
    assert.equal(legacyRecordLink(network, legacyMarketOrigin, path), null);
    assert.equal(legacyRecordLink(network, 'http://localhost:3000', path), null);
  }
  assert.equal(legacyRecordLink(network, publicMarketOrigin, '/jobs/invalid'), null);
  assert.equal(legacyRecordLink({ trustVersion: 1 }, publicMarketOrigin, `/jobs/${key}`), null);
});
