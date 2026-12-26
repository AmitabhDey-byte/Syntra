import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { getConfig } from '../server/config.js';
import { fixtureAsset, fixtureEscrow, fixtureRpc } from './stellar-rpc.js';

const webhookPaths = {
  ledger: 'relay-settlements',
  spend: 'relay-x402-spend',
  negotiation: 'relay-negotiation',
  swarm: 'relay-swarm',
};
const sampleToken = 'local-smoke-test-token';

async function waitFor(check, message) {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    if (await check()) return;
    await delay(250);
  }
  assert.fail(message);
}

test('production image uses the legacy Render settings and sends all four n8n test deliveries', { timeout: 90_000 }, async t => {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;

  const received = new Map();
  const webhook = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const authenticated = request.headers['x-relay-token'] === sampleToken;
    received.set(request.url, { authenticated, payload, idempotency: request.headers['idempotency-key'] });
    response.writeHead(authenticated ? 200 : 401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ accepted: authenticated, deliveryId: payload.deliveryId }));
  });
  webhook.listen(0, '127.0.0.1');
  await once(webhook, 'listening');
  t.after(() => new Promise(resolve => webhook.close(resolve)));

  const localWebhook = `http://127.0.0.1:${webhook.address().port}/webhook/`;
  const journalDir = await mkdtemp(join(tmpdir(), 'syntra-docker-smoke-'));
  const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(RELAY|SYNTRA|STELLAR|UPSTASH)_/i.test(key)));
  const env = { ...systemEnv, HOST: '127.0.0.1', PORT: String(port),
    STELLAR_OPERATOR_SECRET: Keypair.random().secret(),
    STELLAR_RPC_URL: fixtureRpc,
    STELLAR_ASSET_CONTRACT: fixtureAsset,
    STELLAR_ESCROW_CONTRACT: fixtureEscrow,
    STELLAR_FUND_DEMO: '0',
    RELAY_MODE: 'stellar-testnet',
    RELAY_SITE_ORIGIN: origin,
    RELAY_STATE_FILE: join(journalDir, 'journal.json'),
    RELAY_APP_DB: ':memory:',
    RELAY_N8N_TOKEN: sampleToken,
    ...Object.fromEntries(Object.entries(webhookPaths).map(([id, path]) =>
      [`RELAY_N8N_${id.toUpperCase()}_URL`, `${localWebhook}${path}`])),
    NODE_OPTIONS: `--import=${new URL('./stellar-rpc.js', import.meta.url).href}`,
  };
  const oldNeonUrl = 'postgresql://localhost/syntra_smoke';
  assert.equal(getConfig({ ...env, RELAY_NEON_URL: oldNeonUrl }).identityUrl, oldNeonUrl);

  const app = spawn('python', ['-m', 'backend.run'], { env, stdio: 'inherit' });
  const exiting = once(app, 'exit');
  t.after(async () => {
    if (app.exitCode === null) app.kill('SIGTERM');
    await exiting;
    await rm(journalDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  await waitFor(async () => {
    assert.equal(app.exitCode, null, 'Backend exited before becoming ready');
    const result = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    return result?.ok && (await result.json()).status === 'ready';
  }, 'Legacy container configuration did not reach readiness');

  const register = await fetch(`${origin}/api/account/register`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke test', email: 'smoke@example.test', password: 'fixture-password-only' }),
  });
  assert.equal(register.status, 201);
  const cookie = register.headers.get('set-cookie').split(';')[0];
  const headers = { cookie, origin, 'content-type': 'application/json' };
  const deliveries = new Map();
  for (const pipeline of Object.keys(webhookPaths)) {
    const response = await fetch(`${origin}/api/automations/${pipeline}/test`, { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 202, pipeline);
    deliveries.set(pipeline, (await response.json()).id);
  }
  await waitFor(async () => {
    const response = await fetch(`${origin}/api/automations`, { headers });
    assert.equal(response.status, 200);
    const { pipelines, entries } = await response.json();
    assert.ok(pipelines.every(pipeline => pipeline.connected));
    return [...deliveries.values()].every(id => entries.some(entry => entry.id === id && entry.status === 'delivered'));
  }, 'n8n compatibility deliveries did not complete');

  for (const [id, slug] of Object.entries(webhookPaths)) {
    const message = received.get(`/webhook/${slug}`);
    assert.equal(message.authenticated, true);
    assert.equal(message.payload.schema, 'relay.market.v1');
    assert.equal(message.payload.mode, 'test');
    assert.equal(message.idempotency, deliveries.get(id));
  }
});
