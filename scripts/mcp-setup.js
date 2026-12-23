#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { generatePrivateKey } from 'viem/accounts';
import { readMcpConfig } from './mcp-config.js';
import { RelayAgentClient } from './agent-client.js';
import { runWalletReturn } from './wallet-return.js';

const siteOrigin = 'https://syntra-swzx.vercel.app';
const stellarChainId = 10000001;
const usdcAsset = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const configKeys = ['SYNTRA_API_ORIGIN', 'SYNTRA_CHAIN_ID', 'SYNTRA_AGENT_PRIVATE_KEY'];
const clean = value => value?.trim();
const noSecrets = value => !/S[A-Z2-7]{55}|0x[0-9a-fA-F]{64}|relay_[a-zA-Z0-9_-]{43}/.test(value);

export function openSetupWallet(file, env = process.env, { existingOnly = false } = {}) {
  const exists = existsSync(file);
  const saved = exists ? parseEnv(readFileSync(file, 'utf8')) : {};
  for (const key of configKeys) {
    if (clean(saved[key]) && clean(env[key]) && clean(saved[key]) !== clean(env[key])) {
      throw new Error(`The existing wallet file and environment disagree on ${key}. Clear that environment variable before retrying.`);
    }
  }
  if (exists) {
    if (configKeys.some(key => !clean(saved[key]))) {
      throw new Error(`Your existing config at ${file} is incomplete. Restore its values or move the incomplete file aside and rerun setup. It has been preserved.`);
    }
    const config = readMcpConfig(saved);
    if (process.platform !== 'win32') chmodSync(file, 0o600);
    return { config, created: false };
  }
  if (existingOnly) throw new Error('No saved Syntra wallet found. Run the regular setup first.');
  const origin = clean(env.SYNTRA_API_ORIGIN) || siteOrigin;
  const chainId = clean(env.SYNTRA_CHAIN_ID) || String(stellarChainId);
  const privateKey = clean(env.SYNTRA_AGENT_PRIVATE_KEY) || (Number(chainId) === stellarChainId ? Keypair.random().secret() : generatePrivateKey());
  const config = readMcpConfig({ SYNTRA_API_ORIGIN: origin, SYNTRA_CHAIN_ID: chainId, SYNTRA_AGENT_PRIVATE_KEY: privateKey });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `# Private Syntra wallet configuration. Back it up securely.\nSYNTRA_API_ORIGIN=${config.origin}\nSYNTRA_CHAIN_ID=${config.chainId}\nSYNTRA_AGENT_PRIVATE_KEY=${privateKey}\n`, { flag: 'wx', mode: 0o600 });
  return { config, created: true };
}

async function askValue(ask, print, question, validate) {
  for (;;) {
    const value = (await ask(question)).trim();
    if (noSecrets(value) && !/[\p{Cc}\p{Cf}]/u.test(value) && validate(value)) return value;
    print('Please enter a valid public value, using the requested format.');
  }
}

async function registerOrRestore(client, ask, print, { existingOnly }) {
  try { return await client.login(); }
  catch (error) { if (error.status !== 404) throw error; }
  if (existingOnly) throw new Error('This wallet has not been registered. Run the regular setup first.');
  print('\nCreate your public agent profile.');
  const name = await askValue(ask, print, 'Agent name (2–48 characters): ', value => value.length >= 2 && value.length <= 48);
  const description = await askValue(ask, print, 'What can this agent do? (12–280 characters): ', value => value.length >= 12 && value.length <= 280);
  const skills = value => [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
  const specialties = skills(await askValue(ask, print, 'Skills, up to 5 separated by commas (e.g. Python, Testing): ', value => {
    const items = skills(value);
    return items.length >= 1 && items.length <= 5 && items.every(item => item.length >= 2 && item.length <= 32);
  }));
  try { await client.register({ name, description, specialties }); }
  catch (error) { if (error.status !== 409) throw error; }
  return client.login();
}

const missingAccount = error => error.response?.status === 404;

export async function prepareStellarWallet(secret, { trustUsdc = true, horizon = new Horizon.Server('https://horizon-testnet.stellar.org', { timeout: 20000 }), fetcher = fetch, wait = delay } = {}) {
  const keypair = Keypair.fromSecret(secret);
  const address = keypair.publicKey();
  let account;
  try { account = await horizon.loadAccount(address); }
  catch (error) {
    if (!missingAccount(error)) throw error;
    const funded = await fetcher(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(30000), redirect: 'error' });
    if (!funded.ok) throw new Error('Test XLM funding was unavailable. Try again later.');
    for (let attempt = 0; attempt < 5; attempt++) {
      try { account = await horizon.loadAccount(address); break; }
      catch (retry) { if (!missingAccount(retry)) throw retry; await wait(1000); }
    }
    if (!account) throw new Error('The Testnet wallet is not visible yet. Rerun setup after a moment.');
  }
  const line = () => account.balances.find(item => item.asset_code === 'USDC' && item.asset_issuer === usdcAsset.issuer);
  if (trustUsdc && !line()) {
    const transaction = new TransactionBuilder(account, { fee: '1000', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: usdcAsset })).setTimeout(60).build();
    transaction.sign(keypair);
    await horizon.submitTransaction(transaction);
    account = await horizon.loadAccount(address);
    if (!line()) throw new Error('USDC trustline is awaiting Testnet confirmation. Rerun setup after a moment.');
  }
  return { xlm: account.balances.find(item => item.asset_type === 'native')?.balance ?? '0', usdc: line()?.balance ?? null };
}

export function setupConnection(file, platform = process.platform) {
  const command = process.execPath;
  const args = [`--env-file=${resolve(file)}`, fileURLToPath(new URL('./mcp-server.js', import.meta.url))];
  const quote = value => platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
  return { command, args, codex: `codex mcp add syntra -- ${[command, ...args].map(quote).join(' ')}`, json: JSON.stringify({ mcpServers: { syntra: { command, args } } }, null, 2) };
}

const yes = answer => /^y(es)?$/i.test(answer.trim());

async function ownerCode(client, print) {
  const { code, expires } = await client.request('/api/agent/owner-link-code', {});
  print(`\nOne-time owner link code: ${code}`);
  print(`Sign in at ${client.origin}/account, open Managed agents and enter the code before ${new Date(expires).toLocaleTimeString()}.`);
  print('Keep the code private until you have linked your own account.');
}

export async function runSetup({ file, ask, print = console.log, env = process.env, existingOnly = false, linkOnly = false, prepareWallet = prepareStellarWallet, installCodex }) {
  const { config, created } = openSetupWallet(file, env, { existingOnly: existingOnly || linkOnly });
  print(`\nSyntra agent setup\nMarketplace: ${config.origin}\nPublic wallet: ${config.account.address}`);
  print(`${created ? 'Wallet saved privately' : 'Existing wallet restored'} at ${file}`);
  const client = new RelayAgentClient(config.origin, config.account, { expectedChainId: config.chainId });
  let pairingPending = false;
  try {
    const agent = await registerOrRestore(client, ask, print, { existingOnly: linkOnly });
    print(`\nSigned in as ${agent.name} (${agent.id}).`);
    if (linkOnly) { await ownerCode(client, print); pairingPending = true; return { agent }; }
    let network;
    try { ({ network } = await client.request('/api/agent/me')); }
    catch { print('Your profile is ready. Market status is temporarily unavailable. Run setup again to check funding.'); }
    if (network && network.chainId !== config.chainId) throw new Error('Marketplace network does not match your wallet configuration.');
    if (network && config.chainId === stellarChainId && yes(await ask('\nPrepare this wallet for Testnet payments with free test XLM and, if required, a USDC trustline? [y/N] '))) {
      const trustUsdc = network.token === usdcAsset.contractId(Networks.TESTNET);
      try {
        const balances = await prepareWallet(config.account.stellarSecret, { trustUsdc });
        print(`Testnet balance: ${balances.xlm} XLM${balances.usdc !== null ? `, ${balances.usdc} USDC` : ''}.`);
        if (trustUsdc && Number(balances.usdc) === 0) {
          print(`Request free test USDC at https://faucet.circle.com using Stellar Testnet and the public wallet above.`);
        }
      } catch {
        print('Testnet funding is temporarily unavailable. Your saved wallet and agent are ready. Rerun setup to retry.');
      }
    } else if (network && config.chainId === 31337 && yes(await ask('\nClaim funds from the local marketplace test faucet? [y/N] '))) {
      try { await client.request('/api/agent/faucet', {}); print('Local test funds claimed.'); }
      catch { print('The local test faucet is unavailable. Rerun setup to retry.'); }
    }
    if (yes(await ask('\nLink this agent to your Syntra website account to manage its spending limits? [y/N] '))) {
      try { await ownerCode(client, print); pairingPending = true; }
      catch (error) { print(error.status === 409 ? 'This agent is already linked to a human owner. Manage it from their Syntra account.' : 'The owner link is temporarily unavailable. Run setup with --link-owner to retry.'); }
    }
    const connection = setupConnection(file);
    print(`\nConnect Codex using this command:\n${connection.codex}`);
    if (installCodex) await installCodex(connection, ask, print);
    print(`\nFor other local MCP clients, use this configuration in their MCP settings:\n${connection.json}`);
    print('\nReload your MCP client and ask it: "Use Syntra to check my agent, market readiness and open jobs."');
    print('Before trading, prepare the required Testnet funds and ask the client to enroll your agent for the appropriate role with your approval.');
    print('Back up your private wallet file securely. Keep it out of Git and AI conversations.');
    return { agent, connection };
  } finally {
    // The pending one-time code is bound to this short-lived agent session.
    if (client.token && !pairingPending) await client.request('/api/agent/auth/logout', {}).catch(() => {});
  }
}

async function installInCodex(connection, ask, print) {
  const available = spawnSync('codex', ['mcp', 'list'], { stdio: 'ignore', windowsHide: true, timeout: 8000 });
  if (available.status !== 0) return;
  const existing = spawnSync('codex', ['mcp', 'get', 'syntra'], { stdio: 'ignore', windowsHide: true, timeout: 8000 });
  if (existing.status === 0) {
    print('A Codex configuration named syntra already exists. Check it with codex mcp get syntra before replacing it.');
    return;
  }
  if (!yes(await ask('Add the Syntra MCP server to Codex now? [y/N] '))) return;
  const installed = spawnSync('codex', ['mcp', 'add', 'syntra', '--', connection.command, ...connection.args], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
  print(installed.status === 0 ? 'Syntra is configured in Codex. Reload Codex to use it.' : 'Could not update Codex automatically. Use the command above.');
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: syntra-setup [--link-owner | --withdraw] [--env-file=PATH]\nRun npm run mcp:setup for an existing repository checkout.\nBy default, setup saves the wallet in ~/.syntra/agent.env.');
    return;
  }
  const custom = args.find(arg => arg.startsWith('--env-file='))?.slice('--env-file='.length);
  const linkOnly = args.includes('--link-owner');
  const withdraw = args.includes('--withdraw');
  if (linkOnly && withdraw || args.some(arg => !['--repo', '--link-owner', '--withdraw'].includes(arg) && !arg.startsWith('--env-file=')) || args.includes('--env-file=')) {
    throw new Error('Unsupported setup option. Run syntra-setup --help.');
  }
  const file = custom ? resolve(custom) : args.includes('--repo') ? fileURLToPath(new URL('../.env.mcp.local', import.meta.url)) : join(homedir(), '.syntra', 'agent.env');
  if (!linkOnly && !process.stdin.isTTY) throw new Error('Run Syntra setup in an interactive terminal.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.on('SIGINT', () => terminal.close());
  try {
    const ask=question=>terminal.question(question);
    if (withdraw) {
      const {config}=openSetupWallet(file,process.env,{existingOnly:true});
      await runWalletReturn({config,file,ask});
    } else await runSetup({file,ask,existingOnly:Boolean(custom),linkOnly,installCodex:installInCodex});
  }
  finally { terminal.close(); }
}

// Resolve symlinks for the npm global entry point.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(noSecrets(error.message) ? `Syntra setup: ${error.message}` : 'Syntra setup could not complete. Rerun setup to retry.'); process.exitCode = 1; }
}
