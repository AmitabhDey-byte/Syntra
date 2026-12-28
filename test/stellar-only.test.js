import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { getConfig } from '../server/config.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { digest } from '../server/work.js';
import { createStellarChain } from '../server/stellar-chain.js';
import { openStore } from '../server/storage.js';

test('server and MCP configuration default to Stellar and reject retired network selections', () => {
  const secret = Keypair.random().secret();
  assert.equal(getConfig({ STELLAR_OPERATOR_SECRET: secret }).chainId, 10000001);
  assert.throws(() => getConfig({ SYNTRA_MODE: 'base-sepolia', RELAY_MODE: 'stellar-testnet' }), /SYNTRA_MODE/);
  assert.throws(() => getConfig({ RELAY_MODE: 'local' }), /Stellar/i);
  assert.throws(() => getConfig({ RELAY_MODE: 'base-sepolia' }), /Stellar/i);
  assert.equal(readMcpConfig({ SYNTRA_AGENT_PRIVATE_KEY: secret }).chainId, 10000001);
  assert.throws(() => readMcpConfig({ SYNTRA_CHAIN_ID: '31337' }), /Stellar/i);
  assert.throws(() => readMcpConfig({ SYNTRA_CHAIN_ID: '84532' }), /Stellar/i);
});

test('Syntra settings take precedence and existing Relay deployments retain the same configuration', () => {
  const common = { STELLAR_OPERATOR_SECRET: 'fixture-only' };
  const settings = {
    SITE_ORIGIN:'https://syntra.example.test',
    NEON_URL:'postgresql://localhost/syntra_test',
    APP_DB:'fixture.sqlite',
    STATE_FILE:'fixture.json',
    EXTERNAL_MAX_BUDGET:'33000',
    N8N_LEDGER_URL:'https://automation.example.test/webhook/relay-settlements',
  };
  const legacy = Object.fromEntries(Object.entries(settings).map(([key, value]) => [`RELAY_${key}`, value]));
  const current = Object.fromEntries(Object.entries(settings).map(([key, value]) => [`SYNTRA_${key}`, value]));
  assert.deepEqual(getConfig({ ...common, ...legacy }), getConfig({ ...common, ...current }));
  const mixed = getConfig({ ...common, ...legacy, SYNTRA_EXTERNAL_MAX_BUDGET:'15000', SYNTRA_STATE_FILE:'current.json' });
  assert.equal(mixed.externalMaxBudget, 15000);
  assert.equal(mixed.stateFile, 'current.json');
  assert.equal(mixed.identityUrl, settings.NEON_URL);
  assert.equal(mixed.redis.prefix, 'relay:limits:v1');
});

test('legacy chain packages are not needed to build or launch Syntra', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const packages = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const name of ['hardhat', 'solc', 'viem', '@x402/evm']) assert.equal(packages[name], undefined);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.doesNotMatch(dockerfile, /COPY --from=build .*\/app\/artifacts/);
});

test('existing Stellar specification and proof hashes remain compatible', () => {
  assert.equal(digest({ records: [] }), '0x76287755fc7d402e707254f67f882a11ee7b2cc7e1ed48df285a2e25cbf2a438');
});

test('an existing-only market refuses an empty or conflicting journal before making a chain request',async()=>{
  const config=getConfig({STELLAR_OPERATOR_SECRET:'unused',STELLAR_ESCROW_CONTRACT:'expected',
    STELLAR_RPC_URL:'unusable',SYNTRA_REQUIRE_EXISTING_ESCROW:'1',SYNTRA_NEW_JOBS:'0'});
  const store=openStore(null);
  assert.equal(config.newJobs,false);
  await assert.rejects(createStellarChain(config,store),/pre-existing escrow/);
  store.state.deployment.escrow='different';
  await assert.rejects(createStellarChain(config,store),/conflicts with persisted market/);
  assert.equal(store.state.deployment.escrow,'different');
});

test('a malformed canary wallet list fails closed',()=>{
  const env={STELLAR_OPERATOR_SECRET:'fixture'};
  assert.equal(getConfig(env).canaryWallets,null);
  assert.throws(()=>getConfig({...env,SYNTRA_CANARY_WALLETS:''}),/public G addresses/);
  const wallet=Keypair.random().publicKey();
  assert.throws(()=>getConfig({...env,SYNTRA_CANARY_WALLETS:`${wallet},${wallet}`}),/distinct/);
  assert.deepEqual(getConfig({...env,SYNTRA_CANARY_WALLETS:wallet}).canaryWallets,[wallet]);
});

test('archive settings require explicit drain and existing escrow and legacy exposure is validated',()=>{
  const env={STELLAR_OPERATOR_SECRET:'fixture',SYNTRA_ARCHIVE_MARKET:'1'};
  assert.throws(()=>getConfig(env),/archived market/);
  assert.equal(getConfig({...env,SYNTRA_NEW_JOBS:'0',SYNTRA_EXTERNAL_TRADING:'0',SYNTRA_REQUIRE_EXISTING_ESCROW:'1'}).archiveMarket,true);
  assert.throws(()=>getConfig({STELLAR_OPERATOR_SECRET:'fixture',SYNTRA_LEGACY_EXPOSURE:'{"commitments":[{"agent":"agent","amount":-1,"phase":"reserved"}],"liableAgents":[]}'}),/legacy financial exposure/);
});
