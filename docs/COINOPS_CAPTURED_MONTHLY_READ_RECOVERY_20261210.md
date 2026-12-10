# Captured monthly GET recovery — 10 December 2026

## Evidence and boundaries

One captured REAL incident returned HTTP409 while reading `ledger/monthly_gains`
inside the ATH observation stage. The safe provider code was not preserved.
Gateway evidence includes a successful scoped GET near the failure and no409
for the affected time window; this does not establish the cause of the original
response. In particular, do not label it transient, infer a database constraint
failure, or infer an actual ATH transition from the stage alone.

Fresh reconciliation continued while the local BUY gate correctly stayed closed.
The hard-read recovery policy deliberately excluded this unclassified signature.
The compatibility path is pinned to the exact original owner, account, engine,
run, first_seen/last_seen timestamps and diagnostic tuple. A later episode or
another engine does not inherit that authorization. Generic409, provider errors,
permission/schema failures and financial ambiguity remain fail-closed.

## Current-state proof

The existing canonical `resumeLiveRun` performs recovery under its ordinary
lease, authority, fencing and incident CAS. No SQL migration or manual gate
update is involved. Before reopening, two independent proof passes must agree:

- fresh persisted run/configuration under the same lease and unchanged captured scope;
- complete physical slots, canonical monthly/lifetime facts, cumulative goal,
  eligibility and rank, reusing the existing monthly policy;
- fresh Binance state, exact own-order identity, prices, quantities and TP protection;
- settled financial decisions and dispatch acknowledgements; no partial order;
- intact account balances and current account/engine caps;
- unchanged financial ledger and configuration digest, unchanged incident and
  no pending strategy edit immediately before final CAS.

The proof itself performs observations only. It does not reset lifetime, change
strategy, reanchor, create/cancel orders, or replay the failed ATH stage.
Reconciliation resumes naturally only after the guarded gate transition.

## Audit and future handling

The existing LIVE_RESUMED audit carries
`recovery_proof=CAPTURED_MONTHLY_READ_SETTLED_TWICE`. Existing report JSON retains
this event detail; the report format and strategy semantics are unchanged.
Watchdog independently verifies the recovered state and closes the episode.
Proof refusal retains the original cause; a distinct financial fault takes
precedence and remains blocked in the affected engine.

Unknown future409 episodes are not automatically approved by this pinned path.
Investigate their original provider evidence and use canonical operator recovery
only after proving current financial truth. Never extend eligibility by status
alone or manually clear a gate to silence an alert.

Regression coverage: monthly-read-recovery.test.ts,
monthly-read-recovery-server.test.ts, monthly-slot-read.test.ts,
live-read-recovery.test.ts, live-read-recovery-server.test.ts,
live-observation-flow.test.ts and watchdog-policy.test.ts.
All tests use isolated fixtures; no REAL test order is permitted.
