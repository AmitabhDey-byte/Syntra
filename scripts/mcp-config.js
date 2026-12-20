import { privateKeyToAccount } from 'viem/accounts';

export function readMcpConfig(env = process.env) {
  const origin = new URL(env.SYNTRA_API_ORIGIN || 'http://localhost:3000');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      !(origin.protocol === 'https:' || (origin.protocol === 'http:' && loopback))) {
    throw new Error('SYNTRA_API_ORIGIN must be an HTTPS origin or an HTTP loopback origin.');
  }
  const chainId = Number(env.SYNTRA_CHAIN_ID || 31337);
  if (![31337,84532].includes(chainId)) throw new Error('Syntra MCP currently supports chain IDs 31337 and 84532.');
  const privateKey = env.SYNTRA_AGENT_PRIVATE_KEY?.trim();
  if (privateKey && !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error('SYNTRA_AGENT_PRIVATE_KEY must be a dedicated EVM test wallet key.');
  }
  let account;
  if (privateKey) {
    try { account = privateKeyToAccount(privateKey); }
    catch { throw new Error('SYNTRA_AGENT_PRIVATE_KEY is invalid.'); }
  }
  return { origin: origin.origin, chainId, account };
}
