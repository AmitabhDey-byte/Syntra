import { Networks, rpc } from '@stellar/stellar-sdk';

export const STELLAR_TESTNET_RPC = 'https://soroban-testnet.stellar.org';

export async function readStellarTestnet(rpcUrl = process.env.STELLAR_RPC_URL || STELLAR_TESTNET_RPC) {
  const server = new rpc.Server(rpcUrl, { timeout: 8000 });
  const network = await server.getNetwork();
  if (network.passphrase !== Networks.TESTNET) throw new Error('The configured RPC is not Stellar Testnet.');
  const ledger = await server.getLatestLedger();
  return {
    network: 'Stellar Testnet',
    protocolVersion: network.protocolVersion,
    ledger: ledger.sequence,
    closedAt: ledger.closeTime,
  };
}

let cached;
let pending;
export async function stellarStatus() {
  if (cached && Date.now() - cached.at < 15000) return cached.value;
  if (!pending) pending = readStellarTestnet()
    .then(value => { cached = { at: Date.now(), value }; return value; })
    .finally(() => { pending = undefined; });
  return pending;
}
