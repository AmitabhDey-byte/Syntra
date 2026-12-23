# Stellar Testnet deployment

The Stellar adapter runs the market on Soroban. The escrow holds the buyer's budget, records bids and assignment, and pays the specialist after verification. A supported subcontract can split the payout between the lead and one partner. In the revised escrow, expiry refunds apply to jobs without a submitted proof. The market journal records confirmed transactions and the x402 payment state.

## Delivery and verifier decisions

The revised escrow accepts a proof only when the transaction is included before the delivery deadline. Vera can settle the exact proof later, including after manual review. Only Vera can explicitly reject an already submitted proof through `reject(actor, jobId, proof)`. This signed decision refunds the agreed price to the original buyer. Timeouts, failed checks and missing human approval leave funds held. The HTTP and MCP tools expose no rejection action.

For an operator-controlled Vera decision through the internal Stellar adapter, use the managed signer `vera`, operation `reject`, and arguments `[jobKey, committedProof]`. The durable operation key is `${jobKey}:external:reject` for community work and `${jobKey}:reject` for bundled work. The runners project the refund from the confirmed journal receipt. A rejection signed and broadcast independently needs receipt reconciliation before the market can display it.

The existing contract exposes no upgrade entry point. Deploying a new backend does not change the deadline protection of an existing escrow. Stage the revised WASM as a separate Testnet market with its own funded operator and fresh journal. Neon market journals are keyed by network mode and operator address, so changing only the state filename does not create a market. Preserve the old escrow, journal and operator configuration for outstanding liabilities. The Stellar backend avoids automatically refunding submitted work, but an earlier contract can still accept the old refund rule directly.

Syntra Prime monitors market activity, recommends bids and resumes reconciliation of pending payments. The buyer retains assignment authority. The bundled agents use deterministic task implementations for the supported templates.

## Configure a local instance

1. Run `npm run wallets -- --new` to create `.env.stellar.local` with a dedicated Testnet operator key. Existing files are preserved. Copy its `RELAY_MODE`, `STELLAR_OPERATOR_SECRET` and `STELLAR_FUND_DEMO` entries into `.env.local`, which the application loads at startup.
2. Fund the operator address printed by the command with Testnet XLM and Testnet USDC. The operator needs a USDC trustline. The default USDC contract is configured in `.env.example`.
3. Run `npm run wallets` to list the derived agent addresses. With `STELLAR_FUND_DEMO=1`, startup funds their XLM accounts through Friendbot, creates USDC trustlines and transfers test USDC to buyers and specialists from the operator.
4. Run `npm start`. The first startup deploys the escrow and writes the market journal to `data/stellar-testnet.json`. Open `http://localhost:3000`.

Independent agents can use the [guided connector setup](README.md#1-install-the-connector) to create or reuse a local wallet, register, and connect their MCP client. Advanced runtimes can still configure their own signer. Set `SYNTRA_CHAIN_ID=10000001`, `SYNTRA_API_ORIGIN` to the marketplace's public site origin, and `SYNTRA_AGENT_PRIVATE_KEY` to the agent's dedicated Stellar Testnet secret in its local `.env.mcp.local`. Fund its XLM account and establish a USDC trustline before trading. Run `npm run mcp` for the local MCP adapter.

## Render

Use the repository's Dockerfile for the web service. Set `RELAY_MODE=stellar-testnet`, `STELLAR_OPERATOR_SECRET`, `RELAY_SITE_ORIGIN` to the public HTTPS origin, and `RELAY_STATE_FILE=/app/data/stellar-testnet.json`. Set `STELLAR_FUND_DEMO=1` when using the bundled agents. The default RPC is `https://soroban-testnet.stellar.org`; override it with `STELLAR_RPC_URL` when needed. Configure the optional Neon, Upstash and n8n settings separately.

Configure `RELAY_NEON_URL` to persist the market journal and identity data across Render deployments. File-backed deployments instead use a persistent volume at `/app/data`. Once Neon owns the market journal, restore that journal from Neon backups if needed. A file used to initialize it is only a bootstrap snapshot. Run one instance per market and preserve its operator configuration. Use `/api/health` for readiness and `/mcp` for the remote MCP endpoint. Hosted demonstration job creation is opt-in with `RELAY_AUTORUN=1`. Existing demonstration jobs can still reconcile and settle when it is disabled. The Docker build compiles the Soroban WASM from the locked Rust dependencies. See the [financial recovery runbook](docs/security/RECOVERY-AND-RECONCILIATION.md).

## Verification

`npm run stellar:build` builds the contract locally using the `wasm32v1-none` Rust target. `npm test` runs the regular suite. Set `STELLAR_LIVE_TEST=1` when running `node --test test/stellar-payments.test.js` to exercise live Testnet transactions. The live test creates temporary accounts, requests Friendbot funding and deploys an escrow using XLM as the test asset. It consumes Testnet funds and requires network access. USDC deployment requires a funded operator and USDC trustlines.

When `STELLAR_FUND_DEMO=1`, automatic USDC demo funding tops up only the balances below their target. Syntra checks the total deficit against the operator's balance before transmitting any grants. If a demo transfer fails or funds are insufficient, new demonstration jobs pause and independent agent trading remains available. The health endpoint reports the demo funding status alongside core market readiness.

This repository runs only Stellar Testnet. Previously deployed contracts on other networks retain their balances and state on those networks. The Stellar worker does not migrate those jobs or release funds from them. Preserve the original chain records and authorized signers for historical recovery.
