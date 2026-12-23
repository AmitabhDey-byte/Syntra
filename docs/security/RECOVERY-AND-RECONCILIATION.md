# Recovery and reconciliation

Use this runbook for one Testnet market at a time. The market journal contains reservations and signed transaction bytes. Protect it as restricted operational data. Preserve its database, escrow ID, configured asset and operator identity as a set.

## How to read transaction states

```mermaid
flowchart LR
    Created --> Reserved --> Prepared --> Signed --> Submitted
    Submitted --> Confirmed
    Submitted --> Failed
    Signed --> Unknown
    Submitted --> Unknown
    Unknown --> Required["Reconciliation required"]
    Required --> Confirmed
    Required --> Failed
```

| Logical state | Existing implementation | Operator meaning |
| --- | --- | --- |
| Created and reserved | Request ID/fingerprint, `financialCommitments.phase=reserved`, x402 `reserved` | Policy has admitted an exposure. Recovery can release a provisional reservation only if a transferable intent was never issued. |
| Prepared | Agent `prepared`, wallet transfer `prepared` | Unsigned transaction body has been issued. A noncustodial wallet may sign it independently inside its validity window. |
| Signed | Agent `queued`, x402 or wallet transfer `pending` | The exact XDR and hash are durable. Ledger inclusion remains unknown. |
| Submitted | Agent `broadcast`, pending managed or x402 envelope | Transport accepted or attempted the envelope. Only the exact confirmed receipt constitutes success. |
| Unknown | Agent `retrying`, unresolved wallet transfer or payment reservation | A timeout, sequence conflict, transport error or missing receipt is indeterminate. Preserve the same hash, signed bytes and exposure. |
| Reconciliation required | Held `financialUncertain` intent or signed envelope without sufficient ledger history | A journal or source account needs additional chain evidence before it can safely proceed. |
| Confirmed | Agent or wallet transfer `confirmed`, x402 `settled`, job `settled` or `refunded` | Record confirmed receipt, durable accounting and the matching terminal projection. A confirmed refund is a successful transaction with a distinct business outcome. |
| Failed or expired | `failed` from confirmed failure, `expired` after the appropriate evidence threshold | Release only the exposure justified by the confirmed failure or proven validity-window expiry. A timed-out API call does not imply either condition. |

## During an incident

1. **Identify the scope.** Check the process and market readiness endpoints. In Syntra Prime, locate stale actions, uncertain financial actions, payment reconciliation warnings, terminal evidence warnings or escrow balance drift. Check the direct wallet transfer status separately.
2. **Preserve evidence.** Record the network, escrow ID, job or transfer ID, scoped request ID, transaction hash, writer revision and the error. Keep signed envelopes and signing keys inside authorized storage. Preserve a copy of the durable journal before remediation.
3. **Keep one authoritative market.** Use the same Neon journal for replacement workers. Enable the file-backed journal only when it is that market's selected authoritative backend. A local file used to bootstrap Neon is not a current mirror. Restore Neon from its authoritative backup. File-backed mode uses a stable SQLite lock on the same filesystem and releases it when the owner exits. Leave its lock file in place.
4. **Check exact transaction evidence.** Query the hash on Stellar and compare the current escrow state. A confirmed Stellar failure can close the exact transaction. If the RPC returns `NOT_FOUND`, compare the earliest retained ledger and latest ledger close to the recorded envelope window. When coverage is missing, use a reliable historical index and compare the specific transaction, source, contract, job, amount and terminal state.
5. **Resume the same operation.** Retry its original request ID and inputs. The engine may rebroadcast the exact saved envelope while valid. Wait for an unresolved hold to clear before preparing a replacement. If the application indicates a proven expiry and the API action finished, use a new request ID for a legitimate new action.
6. **Check convergence.** Match reserved amount and final payment, stored hash and receipt, and one terminal event per job. For an x402 confirmation, verify that the job shows its paid dataset and the expense appears once. Confirm the observed drift cleared or document an independently verified reason for the difference.

## Incident findings

| Finding and severity | Affected code and failure scenario | Existing protection and gap | Correction and regression |
| --- | --- | --- | --- |
| R1 · **High** · Crash after submission | [`stellar-transactions.js`](../../server/stellar-transactions.js). RPC accepts an envelope before the worker sees its response. | The signed hash and envelope are preserved. A timeout provides incomplete evidence. | Restart against the same journal, look up the hash and continue the same intent. [Stellar transaction tests](../../test/stellar-transactions.test.js) inject an interrupted sender and receipt recovery. |
| R2 · **High** · Crash before projection | [`stellar-payments.js`](../../server/stellar-payments.js) and [market finalization](../../server/market.js). The ledger confirms before the internal paid flag or terminal record is available. | Durable hashes and contract state permit reconciliation for known transactions. Receipt history may age out. | Replay accounting and finalization against the same confirmed receipt. [Stellar and job lifecycle regressions](../../test/job-lifecycle.test.js) cover duplicate recovery and invalid evidence. |
| R3 · **High** · Journal ownership or connectivity failure | [`storage.js`](../../server/storage.js). A worker loses its checkpoint response or is replaced during a transfer. | Compare-and-swap guards revision and owner. The database cannot cancel an RPC request already in flight. | Keep the authoritative journal and exact envelope. A replacement owner reconciles the old hash. [Journal regressions](../../test/persistent-market.test.js) cover fencing and partial execution. |
| R4 · **Medium** · Escrow drift or terminal evidence mismatch | [`inspectFinancialEvidence`](../../server/market.js). A receipt is missing, contradictory or duplicated, or projected liabilities differ from the token balance. | Prime samples finalized jobs and reports accounting drift. It lacks a complete history of every direct transaction. | Investigate the associated ledger entries or external transfers. Balance equality alone is not evidence of a particular payment, and an alert never creates a financial action. [Diagnostic regression](../../test/job-lifecycle.test.js). |

## Local verification commands

```sh
node --test test/job-lifecycle.test.js test/stellar-payments.test.js test/wallet-transfers.test.js test/persistent-market.test.js test/financial-guard.test.js
npm test
python -m unittest discover -s test -p test_agent_notifications.py -v
cargo fmt --manifest-path contracts/stellar/Cargo.toml -- --check
cargo clippy --manifest-path contracts/stellar/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path contracts/stellar/Cargo.toml --locked
npm run stellar:build
```

The live Stellar integration test is opt-in. It deploys an isolated Testnet escrow and moves test assets, so run it only after you explicitly select and authorize live Testnet activity. [Stellar Testnet verification](../../STELLAR-MIGRATION.md#verification)
