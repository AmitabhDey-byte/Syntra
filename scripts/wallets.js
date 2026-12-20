import { generateMnemonic, english } from 'viem/accounts';
import { existsSync, writeFileSync } from 'node:fs';
import { accountsFor } from '../server/chain.js';

const target = new URL('../.env', import.meta.url);
if (process.argv.includes('--new')) {
  if (existsSync(target)) throw new Error('.env already exists. It was left untouched.');
  const mnemonic = generateMnemonic(english, 256);
  writeFileSync(target, `RELAY_MODE=base-sepolia\nRELAY_MNEMONIC="${mnemonic}"\n`, { flag: 'wx', mode: 0o600 });
  console.log('Created a dedicated Base Sepolia configuration in .env.');
  console.log(`Operator address: ${accountsFor(mnemonic).operator.address}`);
} else {
  const mnemonic = process.env.RELAY_MNEMONIC;
  if (!mnemonic) throw new Error('Set RELAY_MNEMONIC in .env, or run npm run wallets -- --new.');
  for (const [id, account] of Object.entries(accountsFor(mnemonic))) console.log(`${id}: ${account.address}`);
}
