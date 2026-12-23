# Soroban escrow security review

This is an internal repository review of the Stellar Testnet escrow. It covers the source and local Soroban test harness. An independent reviewer still needs to verify the deployed artifact, signer configuration, token and operating procedures.

## Authorization and value flow

```mermaid
stateDiagram-v2
    [*] --> Open: buyer authenticates and funds
    Open --> Open: eligible specialist signs a lower valid bid
    Open --> Assigned: buyer signs the exact current offer
    Assigned --> Assigned: optional offer, acceptance and partner proof
    Assigned --> Submitted: assigned specialist commits proof
    Submitted --> Settled: Vera approves the exact proof
    Open --> Refunded: buyer or Vera after deadline
    Assigned --> Refunded: buyer or Vera after deadline
    Submitted --> Refunded: Vera explicitly rejects the exact proof
```

| Entry point in [Escrow](../../contracts/stellar/src/lib.rs) | Authority and invariant |
| --- | --- |
| `__constructor`, `enroll`, `set_paused` | The constructor pins the asset, registrar and verifier. Enrollment authenticates the wallet and checks the registrar permit for this contract, actor, roles and expiration. Pausing requires registrar authorization. |
| `post` | An eligible buyer signs. The job ID is unique, the budget is positive, and the funded amount is moved from the buyer to escrow. |
| `bid`, `assign` | The specialist signs a price within budget. A revision for the same wallet must lower its prior offer. The buyer chooses an eligible specialist at the exact current offer and recovers the difference between budget and price. The recommendation is an application decision. |
| `offer_swarm`, `accept_swarm`, `submit_swarm` | The lead signs one eligible partner offer. The partner signs acceptance and a nonzero proof. Lead, buyer and partner addresses are distinct under the subcontract checks. |
| `submit`, `settle` | The assigned specialist must commit the parent proof before the delivery deadline and after any required partner proof. The configured verifier may approve that exact proof later. Funds go to the stored recipients. |
| `refund_expired`, `reject` | At the deadline, the buyer or Vera can refund open or assigned jobs that have no submitted parent proof. Only Vera can reject an already submitted job by signing for the exact proof. Rejection returns the agreed price to the original buyer. Every payment outcome is terminal. |

The contract accounts in six-decimal market units and converts to seven-decimal token units with checked arithmetic. The contract sets the resulting state before the outgoing token calls. The Soroban execution boundary rolls back the state and transfers when a call fails. The contract uses one fixed asset address. Review that asset and its issuer before trusting a deployment. [Stellar cross-contract calls](https://developers.stellar.org/docs/learn/fundamentals/contract-development/contract-interactions/cross-contract)

## Findings

| Finding and severity | Affected code and failure scenario | Existing protection and gap | Correction and test |
| --- | --- | --- | --- |
| S1 · **Medium** · Active-state archival | `bid`, `offer_swarm`, `accept_swarm` and `submit_swarm` could update their own keys without refreshing the active job. A late operation can incur archival restoration or become temporarily unusable. | Financial state is persistent and writes already extend their own TTL. TTL remains independent of the job's wall-clock deadline. | Refresh the active job on successful bids and subcontract updates. The TTL regressions in [Soroban tests](../../contracts/stellar/src/test.rs) advance the ledger and measure retained TTL. Monitor and exercise archive restoration for idle contracts separately. |
| S2 · **Low** · Negative internal allocation | The payout helper previously skipped an amount below zero, which could hide a future allocation error. | Current assignment and partner-fee checks bound values. Conversion already checks multiplication. | Reject negative allocations and preserve the zero-change case. Test the helper, exact one-unit conversion and integer boundary behavior. |
| S3 · **High** · Delivery cutoff competed with verification | The earlier `settle` and `refund_expired` rules reused the delivery cutoff. Vera's runners tried expiry first, and manual approval stopped at the deadline. An on-time proof could lose its payout while verification was pending. | Submission already required ledger time strictly before the deadline. Settlement already required the configured Vera signer and exact proof. | The revised contract separates delivery from verification and requires explicit, proof-bound rejection for a submitted refund. The runners and manual approval follow that distinction. Rust tests cover both terminal orderings, authorization, the exact boundary, delayed decisions and balances. [Vera regressions](../../test/verification-deadline.test.js) |
| S4 · **High** · Deployment trust and replacement | `__constructor` and [Stellar startup](../../server/stellar-chain.js) trust the configured token and escrow. An incorrect contract, asset or role configuration can prevent recovery or change the trust assumptions. | The constructor checks asset precision. Startup checks the saved operator and asset, the Testnet passphrase and a role read on the escrow. Runtime deployment attestation and a reviewed upgrade path remain open. | Attest the WASM, network, token and roles independently, and rehearse market migration. Existing local tests exercise the source and Stellar Asset Contract, with separate Testnet integration available. |
| S5 · **Medium** · Contract-level audit coverage | `post`, `assign`, `settle` and `refund_expired` currently depend on transaction receipts and the app journal for their business timelines. A direct wallet action can be visible on-chain before it shows in Syntra. | Contract state and ledger receipts remain the source of truth. Custom indexed lifecycle events and historical replay are absent. | Review versioned event emission and historical indexing as a separate contract change. Backend tests cover missing or contradictory receipts without guessing their outcome. |

No critical unauthorized payout path was confirmed within this source review. The test harness checks wallet authorization, exact current offers, duplicate payout and refund rejection, deadline boundaries, subcontract acceptance and proof, failed-transfer rollback, and the conservation of token balances across varied odd-priced splits.

Idle persistent entries may require restoration. An idle escrow also needs an instance and code lifetime plan. [Stellar storage and archival](https://developers.stellar.org/docs/build/guides/storage/choosing-the-right-storage)

An explicit Vera rejection changes who can decide a submitted refund. The buyer receives the existing escrow balance and cannot independently reject a proof. If Vera is unavailable, or a buyer never supplies required manual approval, there is no automatic refund or appeal in the revised contract.

## Verify locally

```sh
cargo fmt --manifest-path contracts/stellar/Cargo.toml -- --check
cargo clippy --manifest-path contracts/stellar/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path contracts/stellar/Cargo.toml --locked
npm run stellar:build
```

The Rust changes affect new deployments built from this source. Existing deployed escrow code stays attached to its deployment. Keep its journal and contract paired while current liabilities are open. See the [external audit boundary](THREAT-MODEL.md#independent-review-and-mainnet-blockers).
