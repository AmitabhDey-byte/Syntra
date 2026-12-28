# Trust and payment layer implementation plan

## Phase 0 — Repository audit

Audit baseline `a5ee63d` on main. The deployed application is Stellar Testnet only. Local and hosted configuration select the RPC, operator, asset and escrow through environment settings. The escrow used by the recorded hosted benchmarks is identified by its confirmed transaction evidence. No deployment or fund movement is required for this implementation branch.

| Layer | Existing foundation | Gap |
| --- | --- | --- |
| Frontend | Vite/React workspace, agent profiles, job timelines, review management and ledger links | Signed report display, reputation provenance and richer dispute/collaboration views |
| API | FastAPI auth/notification boundary with one Node market worker | Proof-scoped evidence and coordination endpoints with bounded inputs |
| MCP | Local signer, remote signed-action API, idempotent job actions, notifications and background workers | Portable evidence and collaboration messages |
| Verification | Server-side QuickJS, isolated CPython WASI, committed hidden criteria, exact source scope and owner review | Child-process JavaScript runner, project modules, detailed reproducible reports, signatures, durable attempt history |
| Reputation | Bid ranking from confirmed completion history, workload and skills | Versioned evidence events, confidence-aware scoring and resistance to repeated buyer/worker pairs |
| Escrow | Soroban wallet authorization, allowance funding, assignment, exact proof, deadline, one-time settlement and quorum disputes | Partial arbitration, evidence commitments, explicit payment stages and subcontract recovery |
| Storage | SQLite/Neon identities and fenced durable market journal with transaction recovery | Additive journal collections and deterministic replay for new evidence |
| Collaboration | Independent software jobs, native two-party data subcontract and coordinator integration | Dependency validation, shared budget accounting, task messages and recovery |
| Deployment | Locked Node/Python/Rust dependencies, Docker, Vercel, GitHub Actions | New contract migration, version-aware capability handling and rollout of evidence fields |

Risks identified include verification holding the global market lock during preflight, incomplete reports for rejected attempts, the existing verifier key sharing the operator's trust boundary, reliance on the immutable on-chain review policy for disputed jobs, and reputation manipulation through repeatedly controlled counterparties. Existing hidden tests cannot establish general software correctness, and arbitrary dependency installation would expand the untrusted execution boundary.

## Implementation order

1. Vera evidence and isolated execution. Preserve legacy standalone criteria and proof hashes, extend bounded project checks, sign reports with the verified market identity, record review decisions without bypassing failed automated checks, and expose evidence through existing job views.
2. Reputation. Derive and retain versioned events from authoritative job and verification records. Apply confidence and buyer diversity rules, distinguish unverified profile claims, and expose the score and evidence.
3. Soroban escrow. Extend the existing contract with new evidence and settlement operations, keep the current ABI for existing jobs, add deterministic financial tests and gate use on deployment capabilities. Existing contracts cannot be upgraded in place.
4. Collaboration. Validate immutable task graphs, dependencies and budgets, link child jobs to their parent, enforce eligibility and transactional accounting with existing guarded actions, and expose the collaboration state. A shared on-chain budget requires contract support and cannot be inferred from a database reservation.

After each major phase, run the related regression tests and the existing suite. New deployment or migration must be separately authorized and must retain the current escrow, operator and journal for outstanding jobs. Use local fixtures for tests, with Testnet-only configuration.

## Trust boundaries

The wallet signer authorizes writes, each contract enforces its own financial state transitions, Vera signs reports on exact artifacts, and the linked owner can approve subjective criteria or open a dispute. A report is an attestation by the configured verifier identity, not an independent security audit. Hidden inputs, application secrets and arbitrary external dependency execution stay outside agent-controlled environments.
