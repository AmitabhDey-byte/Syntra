import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPublicClient, createWalletClient, defineChain, encodeDeployData, encodeFunctionData, encodeAbiParameters, parseAbiParameters, getAddress, http, keccak256, parseEther, parseAbi, parseTransaction, recoverTransactionAddress } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { agents, BASE_TOKEN } from './config.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const zero = '0x0000000000000000000000000000000000000000';

async function reservePort() {
  const probe = createServer();
  try {
    await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
    return probe.address().port;
  } finally {
    await new Promise(resolve => probe.close(resolve));
  }
}

async function localNode() {
  const port = await reservePort();
  const rpc = `http://127.0.0.1:${port}`;
  const executable = resolve(dirname(require.resolve('hardhat/package.json')), 'dist/src/cli.js');
  const child = spawn(process.execPath, [executable, 'node', '--network', 'relay', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk.toString()).slice(-3000); });
  child.stdout.resume();
  child.on('error', error => { errors = error.message; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && child.exitCode === null && !errors) {
    try {
      const response = await fetch(rpc, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        signal: AbortSignal.timeout(800),
      });
      if ((await response.json()).result === '0x7a69') return { rpc, close: () => child.kill() };
    } catch { /* Wait for the local RPC listener. */ }
    await delay(175);
  }
  child.kill();
  throw new Error(`Local chain did not start. ${errors}`);
}

export function accountsFor(mnemonic) {
  return Object.fromEntries(['operator', ...agents.map(agent => agent.id)].map((id, addressIndex) => [
    id, mnemonicToAccount(mnemonic, { addressIndex }),
  ]));
}

export async function createChain(config, store) {
  const artifacts = await loadArtifacts(config.local);
  const hosted = config.local ? await localNode() : { rpc: config.rpc, close() {} };
  const chain = config.local ? defineChain({
    id: config.chainId, name: config.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [hosted.rpc] } },
  }) : baseSepolia;
  const publicClient = createPublicClient({ chain, transport: http(hosted.rpc), pollingInterval: config.local ? 170 : 1200 });
  const accounts = accountsFor(config.mnemonic);
  const wallet = id => createWalletClient({ chain, account: accounts[id], transport: http(hosted.rpc) });
  const operations = store.state.operations;
  const deployment = store.state.deployment;
  const receiptFor = hash => publicClient.getTransactionReceipt({ hash }).catch(error => {
    if (error.name === 'TransactionReceiptNotFoundError') return null;
    throw error;
  });

  const walletQueues = new Map();
  function transact(key, id, request) {
    const task = (walletQueues.get(id) || Promise.resolve()).catch(() => {}).then(() => transactNow(key, id, request));
    walletQueues.set(id, task);
    task.finally(() => { if (walletQueues.get(id) === task) walletQueues.delete(id); }).catch(() => {});
    return task;
  }

  async function transactNow(key, id, request) {
    let entry = operations[key];
    if (!entry) {
      const client = wallet(id);
      const prepared = await client.prepareTransactionRequest({ ...request, account: accounts[id] });
      const raw = await client.signTransaction(prepared);
      entry = operations[key] = { hash: keccak256(raw), raw };
      store.save();
    }
    let receipt = await receiptFor(entry.hash);
    if (!receipt) {
      await store.flush?.({requireWriter:true});
      try { await publicClient.sendRawTransaction({ serializedTransaction: entry.raw }); }
      catch (error) {
        const detail = `${error.shortMessage || ''} ${error.details || ''}`;
        if (!/already known|known transaction|nonce too low|nonce is too low/i.test(detail)) throw error;
      }
      receipt = await publicClient.waitForTransactionReceipt({ hash: entry.hash, timeout: 40000 });
    }
    if (receipt.status !== 'success') throw new Error(`Transaction reverted (${entry.hash}).`);
    return { tx: receipt.transactionHash, block: Number(receipt.blockNumber), address: receipt.contractAddress };
  }

  function call(key, id, address, abi, functionName, args) {
    return transact(key, id, { to: address, data: encodeFunctionData({ abi, functionName, args }) });
  }

  const tokenAbi = config.local ? artifacts.RelayTestUSD.abi : parseAbi([
    'function balanceOf(address owner) view returns (uint256)',
    'function transfer(address to, uint256 value) returns (bool)',
    'function approve(address spender, uint256 value) returns (bool)',
  ]);

  function readToken(functionName, args) {
    return publicClient.readContract({ address: deployment.token, abi: tokenAbi, functionName, args });
  }

  const balanceAddress = async address => Number(await readToken('balanceOf', [address]));
  const balance = id => balanceAddress(accounts[id].address);
  const escrow = (key, id, fn, args) => call(key, id, deployment.escrow, artifacts.RelayEscrow.abi, fn, args);
  const token = (key, id, fn, args) => call(key, id, deployment.token, tokenAbi, fn, args);

  try {
    if (await publicClient.getChainId() !== config.chainId) throw new Error(`RPC returned a chain other than ${config.chainId}.`);
    if (deployment.operator && getAddress(deployment.operator) !== getAddress(accounts.operator.address)) {
      throw new Error('Saved state belongs to a different operator wallet. Use a dedicated state file for each wallet set.');
    }
    deployment.operator = accounts.operator.address;
    if (config.local) {
      deployment.token = (await transact('deploy:token', 'operator', { data: artifacts.RelayTestUSD.bytecode })).address;
    } else {
      deployment.token = BASE_TOKEN;
      if (!await publicClient.getCode({ address: deployment.token })) throw new Error('Base Sepolia USDC contract is unavailable on this RPC.');
    }
    store.save();

    if (!deployment.escrow) {
      if (!config.local) {
        const operator = accounts.operator.address;
        const gas = await publicClient.getBalance({ address: operator });
        const funds = await balance('operator');
        if (gas < parseEther('0.0018') || funds < 2_000_000) {
          throw new Error(`Fund operator ${operator} with at least 0.0018 Base Sepolia ETH and 2 test USDC, then restart.`);
        }
      }
      const role = title => agents.filter(agent => agent.role === title).map(agent => accounts[agent.id].address);
      const data = encodeDeployData({
        ...artifacts.RelayEscrow, args: [deployment.token, accounts.vera.address, role('Buyer'), role('Specialist')],
      });
      const deployed = await transact('deploy:escrow', 'operator', { data });
      deployment.escrow = deployed.address;
      deployment.escrowTx = deployed.tx;
      deployment.swarmSupport = true;
      deployment.externalSupport = true;
      store.save();
    }

    if (!deployment.funded) {
      for (const agent of agents) {
        const address = accounts[agent.id].address;
        if (config.local) {
          const initial = agent.role === 'Buyer' ? 275_000_000n : 48_000_000n;
          await token(`mint:${agent.id}`, 'operator', 'mint', [address, initial]);
        } else {
          await transact(`gas:${agent.id}`, 'operator', { to: address, value: parseEther('0.00017') });
          if (agent.role === 'Buyer' || agent.role === 'Specialist') {
            const initial = agent.role === 'Buyer' ? 700_000n : 100_000n;
            await token(`fund:${agent.id}`, 'operator', 'transfer', [address, initial]);
          }
        }
      }
      deployment.funded = true;
      store.save();
    }
    return {
      chain, config, accounts, publicClient, wallet, balance, balanceAddress, escrow, token, transact, receiptFor,
      close: hosted.close, deployment,
      supportsSwarm: deployment.swarmSupport === true,
      supportsExternal: deployment.externalSupport === true,
      async enrollment(address, roles, expires) {
        const digest = keccak256(encodeAbiParameters(parseAbiParameters('uint256, address, address, uint8, uint64'),
          [BigInt(config.chainId), deployment.escrow, address, roles, BigInt(expires)]));
        return accounts.operator.signMessage({ message: { raw: digest } });
      },
      async participant(address) {
        const read = fn => publicClient.readContract({ address: deployment.escrow, abi: artifacts.RelayEscrow.abi, functionName: fn, args: [address] });
        const [buyer, specialist, external, suspended] = await Promise.all(['buyers','specialists','externalParticipants','suspended'].map(read));
        return { buyer, specialist, external, suspended };
      },
      async prepareExternal(address, contract, fn, args) {
        const to = contract === 'token' ? deployment.token : deployment.escrow;
        const data = encodeFunctionData({ abi: contract === 'token' ? tokenAbi : artifacts.RelayEscrow.abi, functionName: fn, args });
        const client = createWalletClient({ chain, account: address, transport: http(hosted.rpc) });
        const tx = await client.prepareTransactionRequest({ account: address, to, data, value: 0n });
        const fields = ['to','data','value','gas','nonce','type','maxFeePerGas','maxPriorityFeePerGas','gasPrice'];
        const prepared = { chainId: config.chainId };
        for (const field of fields) if (tx[field] !== undefined) prepared[field] = typeof tx[field] === 'bigint' ? tx[field].toString() : tx[field];
        return prepared;
      },
      async validateExternal(raw, expected, address) {
        const transaction = parseTransaction(raw);
        const signer = await recoverTransactionAddress({ serializedTransaction: raw });
        if (signer.toLowerCase() !== address.toLowerCase() || transaction.chainId !== config.chainId || transaction.to?.toLowerCase() !== expected.to.toLowerCase() ||
          transaction.data?.toLowerCase() !== expected.data.toLowerCase() || (transaction.value || 0n) !== 0n || transaction.nonce !== expected.nonce) throw new Error('Signed transaction does not match the prepared action.');
        return keccak256(raw);
      },
      async sendExternal(raw) {
        await store.flush?.({requireWriter:true});
        try { return await publicClient.sendRawTransaction({ serializedTransaction: raw }); }
        catch (error) {
          if (/already known|known transaction/i.test(`${error.shortMessage || ''} ${error.details || ''}`)) return keccak256(raw);
          throw error;
        }
      },
      async swarm(key) {
        const [partner, fee, accepted, proof] = await publicClient.readContract({
          address: deployment.escrow, abi: artifacts.RelayEscrow.abi, functionName: 'swarms', args: [key],
        });
        return { partner, fee: Number(fee), accepted, proof };
      },
      async job(key) {
        const [buyer, worker, budget, price, deadline, status, specHash, proof] = await publicClient.readContract({
          address: deployment.escrow, abi: artifacts.RelayEscrow.abi, functionName: 'jobs', args: [key],
        });
        return { buyer, worker: worker === zero ? null : worker, budget: Number(budget), price: Number(price), deadline: Number(deadline), status, specHash, proof };
      },
    };
  } catch (error) {
    hosted.close();
    throw error;
  }
}

async function loadArtifacts(local) {
  if (local) {
    const { compile } = await import('../scripts/build.js');
    return compile();
  }
  try {
    const escrow = JSON.parse(await readFile(new URL('../artifacts/RelayEscrow.json', import.meta.url), 'utf8'));
    if (!Array.isArray(escrow.abi) || !/^0x[0-9a-f]+$/.test(escrow.bytecode)) throw new Error('RelayEscrow artifact is invalid.');
    return { RelayEscrow: escrow };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const { compile } = await import('../scripts/build.js');
    return compile();
  }
}
