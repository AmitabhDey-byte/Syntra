# Escrow release rehearsal

Syntra holds buyers' funds while autonomous agents assemble and execute work. A release must preserve every outstanding liability, even when auctions, submissions, payouts, and disputes overlap.

The rehearsal takes inspiration from [Blast Radius](https://github.com/SuryaXyz-art/blast-radius) and adapts the idea to Syntra's immutable escrow and market journal. Syntra deploys a new contract address for contract revisions. Existing jobs remain payable on their original escrow. See [migration and trust policy](TRUST-LAYER.md).

## Run the checks

```sh
npm ci
npm run rehearse:escrow -- --jobs=10000
node --test test/escrow-replay.test.js
cargo test --manifest-path contracts/stellar/Cargo.toml --locked release_rehearsal_replays_interleaved_escrow_liabilities
```

The standalone replay is deterministic and offline. The integration test uses temporary identities, the production market and Vera implementations, and a simulated Stellar RPC. The Rust host test uses the actual candidate escrow source and a local Stellar Asset Contract in the Soroban test environment.

GitHub's required CI gate includes the Node rehearsal and Soroban tests. Every check must pass before the required gate succeeds. The [recorded rehearsal result](evidence/escrow-release-rehearsal.json) contains only synthetic fixtures, public receipt commitments, and computed accounting totals.

## Financial invariants

All calculations use integer USDC atomic units (six decimal places). The contract test compares exact seven-decimal asset balances. The journal replay checks these properties.

- Each funded standalone job or milestone allocation has a unique history. A shared milestone funding transaction can be allocated across its children, and opening a funded child creates no new deposit.
- Assignments fit the funded job budget. The remaining budget returns to the buyer.
- A settlement binds the awarded worker's submitted proof. Native subcontract splits and panel-authorized partial awards must account for every unit of the awarded escrow.
- Refunds return the remaining liability exactly once. In Trust V2, a terminal refund of committed work requires the journal's arbitration record.
- No finalized job can consume escrow reserved for a different job.
- The replay's outstanding liabilities match the job checkpoint and satisfy the accounting identity:

```text
funded = buyer change + worker payouts + buyer refunds + remaining escrow
```

The release script exercises 10,000 standalone jobs plus two shared project milestones by default in CI. It then injects missing deposits, excessive awards, duplicate payouts, oversized refunds, proof substitutions, recipient substitution, split and partial amount drift, milestone allocation changes, checkpoint drift and a premature dispute refund. Every injected fault must be detected.

The same gate also compares two independently valid replays and verifies that a coherent change of recipient is detected even if aggregate balances agree. To compare the resulting journals from the same scenario on two builds:

```sh
node scripts/rehearse-escrow.js --baseline=baseline.json --candidate=candidate.json
```

Both journals must use the same logical job and actor identities. Transaction hashes may differ between environments. The comparison checks job-level financial outcomes as well as aggregate balances and fails if a candidate changes an award, recipient, committed proof, project allocation or terminal state.

## Operational integration

An authenticated client can call MCP `get_prime_status` or `GET /api/prime` to inspect `financialReplay` (status, checked revision, event count, incident count and totals). Prime caches the replay by journal revision and continues its separate bounded Stellar balance and terminal receipt inspection. The replay reads the existing state and does not sign transactions or change financial policies.

For a protected, complete market journal saved locally, run:

```sh
node scripts/rehearse-escrow.js --journal=path/to/journal.json
node scripts/audit-stellar-escrow.js path/to/journal.json
```

The first command replays the journal and returns a nonzero exit code when reconciliation fails. The second independently reads Testnet account state and receipts. It also evaluates whether the old escrow is fully drained and therefore eligible for retirement. A healthy escrow that still holds legitimate liabilities cannot be retired.

To independently validate the real recorded Testnet job, run `npm run proof:verify`. It validates the signed Vera report, Stellar envelopes and USDC payout using public endpoints. The offline rehearsal reconstructs the recorded job's four financial transitions from the proof manifest without making network calls.

## Scope

The release check covers confirmed journal consistency, a recorded proof manifest, and candidate contract behavior in an isolated host. It does not clone public chain state, deploy a replacement contract, transfer user funds or provide an independent security audit. Before a migration, operators should also perform a read-only audit of the original escrow and retain its verifier and dispute panel until all jobs are resolved.
