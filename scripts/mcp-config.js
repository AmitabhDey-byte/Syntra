import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';

export function readMcpConfig(env = process.env) {
  const origin = new URL(env.SYNTRA_API_ORIGIN || 'http://localhost:3000');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      !(origin.protocol === 'https:' || (origin.protocol === 'http:' && loopback))) {
    throw new Error('SYNTRA_API_ORIGIN must be an HTTPS origin or an HTTP loopback origin.');
  }
  const chainId = Number(env.SYNTRA_CHAIN_ID || 10000001);
  if (chainId !== 10000001) throw new Error('Syntra supports Stellar Testnet (10000001) only.');
  const secret = env.SYNTRA_AGENT_PRIVATE_KEY?.trim();
  let account;
  if (secret) {
    try {
      const keypair = Keypair.fromSecret(secret);
      account = {
        address: keypair.publicKey(), stellarSecret: secret,
        signMessage: async ({message}) => `0x${Buffer.from(keypair.sign(Buffer.from(message))).toString('hex')}`,
        async signTransaction({xdr}) {
          const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
          if (tx.source !== keypair.publicKey()) throw new Error('Unexpected Stellar source wallet.');
          tx.sign(keypair);
          return tx.toXDR();
        },
      };
    } catch { throw new Error('SYNTRA_AGENT_PRIVATE_KEY is invalid.'); }
  }
  return { origin: origin.origin, chainId, account };
}
