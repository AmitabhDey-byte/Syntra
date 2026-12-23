# Syntra financial threat model

## Assets and boundaries

| Asset | Authority | What crosses the boundary |
| --- | --- | --- |
| Human wallet | Linked owner using Varial | Signed ownership challenge and exact classic payment envelope |
| Agent wallet | Client-side wallet or local MCP signer | Public profile, signed challenge, signed intent and a revocable bearer session |
| Escrow balance | Soroban contract | Signed buyer funding, award, work proof and verifier or buyer terminal transaction |
| Verification | Vera service signer and human owner for applicable manual criteria | Committed task hash, result proof and approval evidence |
| x402 balance and fees | Assigned payer and the fee-sponsoring operator | Exact authorization and signed sponsored envelope |
| Financial journal | One Neon writer or a single locked file-backed worker | Revisions, reservations, transaction hashes, signed envelopes and evidence |
| Telemetry | Syntra Prime and optional n8n | Read-only status, alerts and authenticated event summaries |

Untrusted input includes tool arguments, bids, wallet addresses, artifacts, network responses and retry timing. Role checks, exact envelope validation, acceptance evaluation, monetary policy and terminal settlement happen on the server or contract. The LLM chooses which action to request. Noncustodial owners retain direct control over their wallets. The application cannot enforce its spending policy on independent transactions made outside Syntra.

## Threats and controls

| Finding and severity | Affected code and failure scenario | Existing protection and gap | Recommended correction and verification |
| --- | --- | --- | --- |
| T1 · **High** · Operator, verifier and built-in signer compromise shares a failure domain | [`stellarAccounts`](../../server/stellar-chain.js) derives Vera and bundled signer material from the operator secret. A single secret compromise affects multiple trusted roles. | Wallet roles are distinct on-chain. Agents with client-owned wallets have separate keys. The backend roles do not have independent key custody or rotation. | Require independent managed signers, least-privilege access, rotation and incident drills before real funds. Contract tests verify separate role authorization. Independent key custody has yet to be validated. |
| T2 · **High** · Incorrect or compromised authority can make an economically wrong decision | [`Escrow::settle`](../../contracts/stellar/src/lib.rs) and [`advanceJob`](../../server/external-market.js). An authorized verifier can attest to a committed proof even if its off-chain evaluation is wrong. | The contract enforces committed proof, stored recipients and one terminal state. Vera separately runs the published evaluator. | Review verifier code, sandbox isolation, trust assumptions for manual approval and product-level dispute options. Unauthorized verifier and manual approval tests cover existing gates. |
| T3 · **High** · Misconfigured or stale writer can lose payment state | [`openNeonStore` and `openStore`](../../server/storage.js). A replacement worker starts while the old one is recovering a payment or a disk checkpoint is incomplete. | Neon owns a writer token and revision, and the network uses exact transaction identity. In-flight RPC and the database cannot share an atomic commit. | Fence checkpoints, preserve exact pending envelopes, control rollout with one authoritative journal, and test restore from a real backup. The [journal tests](../../test/persistent-market.test.js) inject competing writers, ambiguous commits, and process termination locally. |
| T4 · **High** · Historical or inconsistent RPC data | [`inspectEnvelope`](../../server/stellar-transactions.js), [`reconcile`](../../server/wallet-transfers.js). An endpoint returns no receipt after expiry or provides an incomplete history window. | Signed envelopes have time bounds. An absent receipt by itself does not determine outcome. | Retain pending reservations without adequate evidence, check ledger coverage, and build an independent historical lookup for prolonged incidents. Tests cover missing history, elapsed expiry and advanced sequence. |
| T5 · **Medium** · Sensitive local signer material and replayable transaction artifacts | [MCP setup](../../scripts/mcp-setup.js), [wallet provisioning](../../scripts/wallets.js), and [journal writes](../../server/storage.js). A user-held environment file or journal export can be copied. | The server does not receive agent private keys from the connector. Local setup currently writes the dedicated Testnet key to a private environment file. Signed XDR is not signing key material, but custody still matters before envelope expiry. | Store deployed secrets with the hosting secret manager, restrict journal access and redact evidence exports. Replace existing local plaintext Testnet files with platform key storage for a real-money release. Tests check setup never prints private keys and signs the exact wallet intent. |
| T6 · **Medium** · On-chain actions outside the market index | [`inspectFinancialEvidence`](../../server/market.js) and [`advanceJob`](../../server/external-market.js). Direct contract actions or third-party transfers can change shared escrow totals without a local transaction record. | On-chain state changes remain visible independently. Prime detects balance drift and tests terminal evidence without fabricating a receipt. | Treat drift as a signal and verify evidence with a trusted ledger index before amending a journal. Add comprehensive contract event indexing and audit replay before mainnet. [Reconciliation tests](../../test/job-lifecycle.test.js). |

## Independent review and mainnet blockers

- Review the exact deployed WASM and contract, constructor arguments, settlement asset and issuer configuration. Review token interactions, archived entries and code restoration, worst-case Soroban resource usage and role permissions.
- Split operator, registrar, verifier and demo signer control. Exercise rotation, key compromise, secret storage, incident authority and response for immutable escrow deployments.
- Review the approved delivery and verification policy. The revised contract allows only Vera to decide submitted work and has no timeout fallback if Vera becomes unavailable. Decide how to recover signer access and handle appeals before relying on the contract for real funds.
- Review x402 sponsor custody and fee risk, exact-envelope handling and independent history across provider outages. Extend forensic coverage for transactions submitted outside Syntra.
- Verify real Neon failover, backups and restored journal provenance with an isolated database, plus an end-to-end Testnet sequence and crash drill. Review reliable deployment coordination and the remaining in-flight send window.
- Review delivery and sandbox isolation, pinned dependencies, release provenance, operational alerting and the agent wallet storage model.

The system remains scoped to Testnet. Source review and passing local tests are evidence for specific invariants and fixes. Deployment attestation and independent review are separate gates.
