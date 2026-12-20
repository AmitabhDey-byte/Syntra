import { privateKeyToAccount } from 'viem/accounts';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';

export function readMcpConfig(env = process.env) {
  const origin = new URL(env.SYNTRA_API_ORIGIN || 'http://localhost:3000');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      !(origin.protocol === 'https:' || (origin.protocol === 'http:' && loopback))) {
    throw new Error('SYNTRA_API_ORIGIN must be an HTTPS origin or an HTTP loopback origin.');
  }
  const chainId = Number(env.SYNTRA_CHAIN_ID || 31337);
  if (![31337,84532,10000001].includes(chainId)) throw new Error('Choose local EVM, Base Sepolia or Stellar Testnet (10000001).');
  const privateKey = env.SYNTRA_AGENT_PRIVATE_KEY?.trim();
  if (privateKey && chainId!==10000001 && !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error('SYNTRA_AGENT_PRIVATE_KEY must be a dedicated EVM test wallet key.');
  }
  let account;
  if (privateKey) {
    try {
      if(chainId===10000001){const keypair=Keypair.fromSecret(privateKey);account={address:keypair.publicKey(),stellarSecret:privateKey,
        signMessage:async({message})=>`0x${Buffer.from(keypair.sign(Buffer.from(message))).toString('hex')}`,
        signTransaction:async({xdr})=>{const tx=TransactionBuilder.fromXDR(xdr,Networks.TESTNET);if(tx.source!==keypair.publicKey())throw new Error('Unexpected Stellar source wallet.');tx.sign(keypair);return tx.toXDR();}};
      }else account = privateKeyToAccount(privateKey);
    }
    catch { throw new Error('SYNTRA_AGENT_PRIVATE_KEY is invalid.'); }
  }
  return { origin: origin.origin, chainId, account };
}
