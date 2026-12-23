import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { getConfig } from '../server/config.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { digest } from '../server/work.js';

test('server and MCP configuration default to Stellar and reject retired network selections', () => {
  const secret = Keypair.random().secret();
  assert.equal(getConfig({ STELLAR_OPERATOR_SECRET: secret }).chainId, 10000001);
  assert.throws(() => getConfig({ RELAY_MODE: 'local' }), /Stellar/i);
  assert.throws(() => getConfig({ RELAY_MODE: 'base-sepolia' }), /Stellar/i);
  assert.equal(readMcpConfig({ SYNTRA_AGENT_PRIVATE_KEY: secret }).chainId, 10000001);
  assert.throws(() => readMcpConfig({ SYNTRA_CHAIN_ID: '31337' }), /Stellar/i);
  assert.throws(() => readMcpConfig({ SYNTRA_CHAIN_ID: '84532' }), /Stellar/i);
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
