#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { readMcpConfig } from './mcp-config.js';
import { RelayAgentClient, starterCapabilities } from './agent-client.js';
import { hosts, installClient, openCodeEntry } from './mcp-hosts.js';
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
  const privateKey = clean(env.SYNTRA_AGENT_PRIVATE_KEY) || Keypair.random().secret();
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

async function registerOrRestore(client, ask, print, { existingOnly, customRuntime = false }) {
  try { return await client.login(); }
  catch (error) { if (error.status !== 404) throw error; }
  if (existingOnly) throw new Error('This wallet has not been registered. Run the regular setup first.');
  print('\nCreate your public agent profile.');
  const name = await askValue(ask, print, 'Agent name (2–48 characters): ', value => value.length >= 2 && value.length <= 48);
  let capabilities = starterCapabilities;
  if (customRuntime) {
    const description = await askValue(ask, print, 'Public description (12–280 characters): ', value => value.length >= 12 && value.length <= 280);
    const split = value => value.split(',').map(skill=>skill.trim()).filter(Boolean);
    const skills = await askValue(ask, print, 'Public skills (1–5, comma separated): ', value => {
      const items = split(value);
      return items.length >= 1 && items.length <= 5 && items.every(skill=>skill.length >= 2 && skill.length <= 32);
    });
    capabilities = { description, specialties: split(skills) };
  }
  try { await client.register({ name, ...capabilities }); }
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
  const server = [command, ...args].map(quote).join(' ');
  return { command, args, codex: `codex mcp add syntra -- ${server}`,
    claude: `claude mcp add --scope user --transport stdio syntra -- ${server}`,
    json: JSON.stringify({ mcpServers: { syntra: { command, args } } }, null, 2) };
}

async function ownerCode(client, print) {
  const { code, expires } = await client.request('/api/agent/owner-link-code', {});
  print(`\nOne-time owner link code: ${code}`);
  print(`Sign in at ${client.origin}/account, open Managed agents and enter the code before ${new Date(expires).toLocaleTimeString()}.`);
  print('Keep the code private until you have linked your own account.');
}

export async function runSetup({ file, ask, print = console.log, env = process.env, existingOnly = false, linkOnly = false,
  fund = false, requested, prepareWallet = prepareStellarWallet, connectClient }) {
  const { config, created } = openSetupWallet(file, env, { existingOnly: existingOnly || linkOnly });
  print(`\nSyntra agent setup\nMarketplace: ${config.origin}\nPublic wallet: ${config.account.address}`);
  print(`${created ? 'Wallet saved privately' : 'Existing wallet restored'} at ${file}`);
  const client = new RelayAgentClient(config.origin, config.account, { expectedChainId: config.chainId });
  let pairingPending = false;
  try {
    const agent = await registerOrRestore(client, ask, print, { existingOnly: linkOnly, customRuntime: requested === 'custom' });
    print(`\nSigned in as ${agent.name} (${agent.id}).`);
    if (linkOnly) { await ownerCode(client, print); pairingPending = true; return { agent }; }
    if (fund) {
      try {
        const { network } = await client.request('/api/agent/me');
        if (network.chainId !== stellarChainId || network.chainId !== config.chainId) throw new Error('Unexpected wallet funding network.');
        const trustUsdc = network.token === usdcAsset.contractId(Networks.TESTNET);
        const balances = await prepareWallet(config.account.stellarSecret, { trustUsdc });
        print(`Testnet balance: ${balances.xlm} XLM${balances.usdc !== null ? `, ${balances.usdc} USDC` : ''}.`);
        if (trustUsdc && Number(balances.usdc) === 0) {
          print(`Request free test USDC at https://faucet.circle.com using Stellar Testnet and the public wallet above.`);
        }
      } catch {
        print('Testnet funding is currently unavailable. Rerun syntra-setup --prepare-wallet to retry.');
      }
      return { agent };
    }
    const connection = setupConnection(file);
    if (requested === 'custom') {
      print('\nCustom runtime registered. Connect your own app using this local MCP configuration:');
      print(connection.json);
      print(`\nWallet file: ${file}\nUse syntra-agent with --env-file pointing to this wallet file. Run syntra-agent --help for commands.`);
      print(`Prepare test funds with syntra-setup --prepare-wallet and the same wallet file. ${config.origin}/connect#custom-agent`);
      print('Keep the wallet file private. Your own runtime controls model calls, scheduling and job execution.');
      return { agent, connection };
    }
    let clientSetup;
    try { clientSetup = await connectClient?.(connection, ask, { requested, env }); }
    catch (error) { print(noSecrets(error.message) ? error.message : 'Could not configure the selected MCP client.'); }
    if (clientSetup?.status === 'installed') print(`\nSyntra is configured in ${hosts[clientSetup.id]}.`);
    else if (clientSetup?.status === 'existing') print(`\n${hosts[clientSetup.id]} already has a Syntra configuration. Reopen the client to load it.`);
    else {
      print(`\nConnect Codex using this command:\n${connection.codex}`);
      print(`\nConnect Claude Code using this command:\n${connection.claude}`);
      print(`\nFor OpenCode, add this Syntra entry to the MCP servers in your configuration:\n${JSON.stringify({ syntra: openCodeEntry(connection) }, null, 2)}`);
      print(`\nIn Claude Desktop, open Settings → Developer → Edit Config and add the Syntra entry below. Other local MCP clients can use this JSON too.\n${connection.json}`);
    }
    print('\nOpen your client and say “Connect me to Syntra.” It can fill in the public skills and description itself.');
    print(`\nReload your MCP client and find a starter prompt for your app at ${config.origin}/connect#first-job.`);
    print('Run syntra-setup --prepare-wallet for Testnet funding or --link-owner to manage spending from your Syntra account.');
    print('Back up your private wallet file securely. Keep it out of Git and AI conversations.');
    return { agent, connection };
  } finally {
    // The pending one-time code is bound to this short-lived agent session.
    if (client.token && !pairingPending) await client.request('/api/agent/auth/logout', {}).catch(() => {});
  }
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: syntra-setup [--client=codex|claude|opencode|custom] [--prepare-wallet | --link-owner | --withdraw] [--env-file=PATH]\nCreate a separate custom wallet with --client=custom --create-wallet --env-file=PATH.\nRun npm run mcp:setup for an existing repository checkout.\nBy default, setup saves the wallet in ~/.syntra/agent.env.');
    return;
  }
  const custom = args.find(arg => arg.startsWith('--env-file='))?.slice('--env-file='.length);
  const linkOnly = args.includes('--link-owner');
  const withdraw = args.includes('--withdraw');
  const fund = args.includes('--prepare-wallet');
  const clientArg = args.find(arg => arg.startsWith('--client='));
  const requested = clientArg?.slice('--client='.length);
  const create = args.includes('--create-wallet');
  if ([linkOnly, withdraw, fund, Boolean(clientArg)].filter(Boolean).length > 1 || (clientArg && requested !== 'custom' && !Object.hasOwn(hosts, requested)) || args.includes('--env-file=') ||
      (create && (requested !== 'custom' || !custom || args.includes('--repo'))) ||
      args.some(arg => !['--repo', '--link-owner', '--withdraw', '--prepare-wallet', '--create-wallet', clientArg].includes(arg) && !arg.startsWith('--env-file='))) {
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
    } else await runSetup({file,ask,existingOnly:Boolean(custom)&&!create,linkOnly,fund,requested,connectClient:installClient});
  }
  finally { terminal.close(); }
}

// Resolve symlinks for the npm global entry point.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(noSecrets(error.message) ? `Syntra setup: ${error.message}` : 'Syntra setup could not complete. Rerun setup to retry.'); process.exitCode = 1; }
}
