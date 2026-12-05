# Ledger transport with lossless configuration dictionary

`read_live_ledger_snapshot_compact` is a service-only, SECURITY INVOKER, stable
GET RPC. It reads the same slots, slot accounts and first 500 chronological
orders as `read_live_ledger_snapshot`, in one MVCC snapshot and exact
run/tenant/engine scope. The original RPC remains for rollback and older web.

Transport version 2 moves repeated order `config_snapshot` JSON into an
invocation-local dictionary. Exact JSONB equality and dense rank assign array
references; no hash collision, omission, rounding, cached financial state or
change to persisted history is involved. Ranking the bounded first page avoids
pairwise joins of large JSON documents. The first additive migration introduced
the unused RPC; the follow-up removed that expensive join before web adoption.

The web reconstructs every order before ownership, topology, protection and
financial validation. Each reconstructed configuration is an independent clone.
Missing/malformed references, wrong transport versions and oversized pages fail
closed. A full 500-row page still fetches the canonical subsequent REST pages;
the dictionary never replaces pagination or a later-stage fresh observation.

There is no create/cancel, trading-rule, target, fee, capital, TP, lease or
idempotency change. No executor restart is required for this web/SQL transport.
No grants are added to anon/authenticated; underlying RLS remains authoritative.

Validation: decoder corruption/aliasing tests, SQL full-payload equivalence and
scope/grants, real runRows pagination/transient retry, recovery isolation and
simulated simultaneous fills. Production validation returns only byte counts,
structural equality and query duration, never ledger payloads. A read-only
comparison must reconstruct `orders` using each `config_snapshot_ref`, retain
ordinality and compare the complete slots/accounts/orders object with v1.

Rollback: return the web caller to v1 and its existing reader; preserve both
additive functions and history. Never edit financial rows to repair transport.
Financial cost reports and private benchmark artifacts are not published here.
