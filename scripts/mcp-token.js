import { readMcpConfig } from './mcp-config.js';
import { RelayAgentClient } from './agent-client.js';

try {
  const { origin, chainId, account } = readMcpConfig();
  if (!account) throw new Error('Set SYNTRA_AGENT_PRIVATE_KEY for a wallet already registered with Syntra.');
  const client = new RelayAgentClient(origin, account, { expectedChainId: chainId });
  await client.login();
  // stdout is intended for a local shell assignment; never log the token to a shared service.
  process.stdout.write(client.token + '\n');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
