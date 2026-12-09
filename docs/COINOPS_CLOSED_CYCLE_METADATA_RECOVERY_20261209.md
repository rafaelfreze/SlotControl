# Closed-cycle metadata recovery — 2026-12-09

CoinOps REAL uses the canonical engine cycle rollover, existing authority,
leases, idempotency and a restricted coordinator principal. No strategy changes.

## Root cause

The coordinator restart wrapper contained an EXCEPTION block. PostgreSQL executes
such a block as a subtransaction: the inserted successor xmin can differ from
pg_current_xact_id(). The unchanged guard rejected insertion of its child slots.
The statement rolled back, but the two administrative decisions COMPLETE_CYCLE
and REANCHOR had already been marked DISPATCHED in earlier HTTP transactions.
A later dispatch CAS correctly refused to claim them again.

Remove only the restart wrapper's exception handler. Success still restores the
temporary legacy JWT claim. Failure rolls back that SET LOCAL and all writes,
including when an outer caller catches the failure. Keep SECURITY DEFINER,
empty search_path, existing grants and the strict same-transaction fence.
Migration: 20261209132500_fix_coordinator_restart_subtransaction.sql.

## Administrative replay and recovery

Only the exact original STRATEGY_DECISION_UPDATE_FAILED / RESTART_CYCLE signature
qualifies for automatic proof. A protected engine defers rollover while its
current metadata incident is being reconciled and verified. The canonical resume
requires fresh permissions/config/caps, a complete physical grid, zero positions
and resident orders, a unique CLOSED slot and settled historical orders.
The captured first-cycle shape is intentionally narrow: one filled INITIAL BUY,
one filled TP and one canceled zero-fill ENTRY BUY. Confirm each exact order in
Binance, settled financial decisions, no unacknowledged dispatch and no successor.
Compare both original administrative payloads to the current canonical plan;
no arbitrary DISPATCHED intent or order action may inherit this exception.
Repeat the full proof under lease and compare its fingerprint before the incident
CAS and reopening the existing BUY gates. Emit LIVE_RESUMED with
recovery_proof=CLOSED_CYCLE_METADATA_SETTLED_TWICE. Watchdog preserves the exact
original root when only this recovery proof is refused; a new financial error wins.

The next normal cycle may reuse an unchanged administrative dispatch marker.
PENDING markers still require the original dispatch CAS; generic financial
create/cancel/TP dispatch remains unchanged. The canonical reset key creates one
successor; its first financial POST requires fresh successor authority/barrier.
The proof/resume itself never creates, cancels or tests an exchange order.
Unknown outcomes, changed intent, partial fill, multiple successors, missing
historical evidence or unsafe permission retain engine-local containment.

## Certification

Real PostgreSQL fixtures reproduce old failure and corrected rollover, claim
restoration and rollback, child insertion, original decision completion after
commit, idempotency and denial of old-authority financial writes on the successor.
Keep fixtures isolated from Production and reuse canonical catalog guards/RLS.
Offline replay of an incident snapshot is diagnostic, never a trading action.
Publish one reviewed web/coordinator release, apply only this migration after
checking remote history, then roll coordinators sequentially. No native executor
restart is required if its code fingerprint is unchanged. Validate natural cycles,
run lineage, physical slots, lifetime/goal continuity, TP/NEXT BUY, independent
Watchdog closure and preservation of sibling engines. Keep financial reports private.

PostgreSQL reference: https://www.postgresql.org/docs/17/plpgsql-transactions.html