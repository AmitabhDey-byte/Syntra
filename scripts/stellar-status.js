import { readStellarTestnet } from '../server/stellar-network.js';

try {
  console.log(JSON.stringify(await readStellarTestnet(), null, 2));
} catch (error) {
  console.error('Stellar Testnet status unavailable:', error.message);
  process.exitCode = 1;
}
