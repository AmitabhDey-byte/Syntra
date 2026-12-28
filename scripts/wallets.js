import { Keypair } from '@stellar/stellar-sdk';
import { existsSync, writeFileSync } from 'node:fs';
import { stellarAccounts } from '../server/stellar-chain.js';

const target = new URL('../.env.stellar.local', import.meta.url);
if (process.argv.includes('--new')) {
  if (existsSync(target)) throw new Error('.env.stellar.local already exists.');
  const keypair = Keypair.random();
  writeFileSync(target, `SYNTRA_MODE=stellar-testnet\nSTELLAR_OPERATOR_SECRET=${keypair.secret()}\nSTELLAR_FUND_DEMO=1\n`, { flag: 'wx', mode: 0o600 });
  console.log('Created a dedicated Stellar Testnet configuration in .env.stellar.local.');
  console.log(`Operator address: ${keypair.publicKey()}`);
} else {
  const secret = process.env.STELLAR_OPERATOR_SECRET;
  if (!secret) throw new Error('Set STELLAR_OPERATOR_SECRET in .env.local, or run npm run wallets -- --new.');
  for (const [id, account] of Object.entries(stellarAccounts(secret,process.env.STELLAR_VERA_SECRET))) console.log(`${id}: ${account.address}`);
}
