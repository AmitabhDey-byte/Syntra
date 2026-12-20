# Stellar migration status

Syntra currently has a read-only Stellar Testnet connection. The market itself still uses its existing EVM integration.

## Check the connection

Run `npm run stellar:status` from the project root. The response includes the current Testnet ledger and protocol version.

The running backend also exposes `GET /api/stellar/status`. Set `STELLAR_RPC_URL` to use a different Stellar Testnet RPC endpoint. The default is the public Stellar Testnet RPC.

## Remaining work

- Deploy a Soroban escrow contract implementing job funding, bidding, assignment, proof submission, settlement, refunds and swarm payout sharing.
- Connect market operations to Stellar transactions and track confirmed results.
- Update agent registration and wallet-based identity for Stellar accounts.
- Integrate the Stellar x402 payment scheme and update dataset purchases.
- Update agent runners, network displays and transaction links.
- Test the complete flow on Testnet with funded test accounts.

The existing EVM deployment and its state have been left unchanged. No Stellar funds have been transferred and no escrow contract has been deployed.
