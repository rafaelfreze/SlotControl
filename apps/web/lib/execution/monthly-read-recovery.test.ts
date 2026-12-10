import assert from "node:assert/strict";
import test from "node:test";
import { cumulativeSlotGoal } from "./cumulative-slot-goal.ts";
import { rankMonthlySlots } from "./monthly-slot-policy.ts";
import { assertCapturedMonthlyReadScope, isCapturedMonthlyReadRecovery, monthlyReadRecoveryProof,
  type MonthlyReadRecoveryRun } from "./monthly-read-recovery.ts";

const now = Date.parse("2026-12-10T22:30:00Z");
function fixture() {
  const run: MonthlyReadRecoveryRun = { id: "13a9cd2a-efed-4239-9c58-a6673d5b3322",
    trading_engine_id: "93f1b53c-e0c8-4a56-8dce-91a65a41fd71", product_id: "162a3e3f-d994-4e74-90db-ae666924c77f",
    tenant_id: "371dbf6e-2ce4-4bfe-9e15-3a25f2905607", user_id: "6ecc0b31-97f1-4cbd-890e-17863cbcd7c6",
    operator_id: "d508bb3e-5a1d-4579-bd7a-de171c118d25", exchange_account_id: "bd53d78d-9dd2-4401-8e03-3fbafe7c1198",
    status: "ACTIVE", previous_run_id: null, last_reconciled_at: "2026-12-10T22:29:30Z", asset: "BTC", quote_asset: "USDT",
    symbol: "BTCUSDT", slot_count: 25, config_version: 2, gain_rate: .055, entry_regime: "NORMAL", entry_spacing: .02,
    ath_period_key: "2026-12", ath_transition_key: null, anchor_price: 98000, config_snapshot: {} };
  const incident = { alert_key: `LIVE_RUN:${run.id}:CRITICAL`, code: "COINOPS_LIVE_LEDGER_READ_FAILED",
    first_seen_at: "2026-12-10T21:35:37.315458+00:00", last_seen_at: "2026-12-10T21:35:37.234+00:00",
    details: { stage: "ATH_TRANSITION", root_code: "COINOPS_LIVE_LEDGER_READ_FAILED", source: "ENGINE",
      read_path: "ledger/monthly_gains", http_status: 409, read_attempts: 1 } };
  const goal = cumulativeSlotGoal({ policy: "CUMULATIVE_LIFETIME_V1", anchor_at: "2026-10-02T12:00:00Z",
    schedule: [{ effective_period: "2026-10", monthly_target: 7, source: "FIRST_BUY" }] }, new Date(now));
  run.config_snapshot = { gain_rate: .055, normal_spacing_rate: .02, post_ath_spacing_rate: .02,
    slot_goal_state: goal, source_config_version: 2, entry_grid_contexts: { price: { anchor: 98000, spacing: .02 } } };
  const statuses = rankMonthlySlots("BTC", new Date(now), Array.from({ length: 25 }, (_, index) => ({
    physicalSlotNumber: index + 1, physicalSlotId: `REAL:${run.trading_engine_id}:${index + 1}`,
    lifetimeGainCount: index === 0 ? 9 : 0, monthlyGainCount: index === 0 ? 2 : 0,
    marketGainCount: index === 0 ? 9 : 0, manualGainCount: 0,
    monthlyMarketGainCount: index === 0 ? 2 : 0, monthlyManualGainCount: 0,
    balanceUsdc: 10, entryState: index === 0 ? "OPEN" : "PLANNED", entryBlocked: index === 0,
  })), goal.target, 25, "MONTHLY_GAINS_V1", goal);
  return { run, incident, statuses };
}
const denied = /COINOPS_LIVE_MONTHLY_READ_RECOVERY_UNPROVEN/;

test("captured signature is only a candidate; hard provider faults, other resources and attempts remain denied", () => {
  const { incident } = fixture();
  assert.equal(isCapturedMonthlyReadRecovery(incident.code, incident.details), true);
  for (const patch of [{ http_status: 403 }, { http_status: 503 }, { read_attempts: 2 },
    { read_path: "ledger/orders" }, { stage: "RECONCILE_ORDERS" }, { source: "WATCHDOG" },
    { provider_code: "23505" }, { provider_code: "42501" }, { provider_code: "" }, { metadata_path: "read" }])
    assert.equal(isCapturedMonthlyReadRecovery(incident.code, { ...incident.details, ...patch }), false);
  assert.equal(isCapturedMonthlyReadRecovery("COINOPS_MONTHLY_GAIN_LEDGER_UNAVAILABLE", incident.details), false);
});

test("only the captured episode, account and original run can reach the proof", () => {
  const f = fixture();
  assert.doesNotThrow(() => assertCapturedMonthlyReadScope(f.run, f.incident));
  for (const patch of [{ id: "other" }, { trading_engine_id: "other" }, { exchange_account_id: "other" },
    { tenant_id: "other" }, { operator_id: "other" }, { product_id: "other" }, { user_id: "other" },
    { previous_run_id: "predecessor" }, { status: "PAUSED" }, { symbol: "BTCBRL" }, { slot_count: 100 }])
    assert.throws(() => assertCapturedMonthlyReadScope({ ...f.run, ...patch }, f.incident), denied);
  for (const patch of [{ first_seen_at: "2026-12-10T21:35:38Z" }, { last_seen_at: "2026-12-10T21:35:38Z" },
    { alert_key: "LIVE_RUN:other:CRITICAL" }])
    assert.throws(() => assertCapturedMonthlyReadScope(f.run, { ...f.incident, ...patch }), denied);
});

test("canonical proof is deterministic, read-only, order independent and JSONB key-order independent", () => {
  const f = fixture(), before = JSON.stringify(f);
  const proof = monthlyReadRecoveryProof(f.run, f.incident, f.statuses, now);
  assert.match(proof, /^[a-f0-9]{64}$/);
  assert.equal(monthlyReadRecoveryProof(f.run, f.incident, [...f.statuses].reverse(), now + 1000), proof);
  const reordered = { ...f.run, config_snapshot: Object.fromEntries(Object.entries(f.run.config_snapshot).reverse()) };
  assert.equal(monthlyReadRecoveryProof(reordered, f.incident, f.statuses, now), proof);
  assert.equal(JSON.stringify(f), before);
});

test("a fresh post-incident reconciliation and the complete physical set are mandatory", () => {
  const f = fixture();
  for (const at of ["invalid", "2026-12-10T21:35:37Z", new Date(now - 150001).toISOString(), new Date(now + 1).toISOString()])
    assert.throws(() => monthlyReadRecoveryProof({ ...f.run, last_reconciled_at: at }, f.incident, f.statuses, now), denied);
  for (const rows of [f.statuses.slice(1), [...f.statuses, f.statuses[0]],
    [f.statuses[0], ...f.statuses.slice(0, 24)], f.statuses.map((s, i) => i ? s : { ...s, physicalSlotId: "REAL:foreign:1" })])
    assert.throws(() => monthlyReadRecoveryProof(f.run, f.incident, rows, now), denied);
});

test("count, period, goal and computed-rank inconsistencies fail closed", () => {
  for (const patch of [{ lifetimeGainCount: -1 }, { monthlyGainCount: null }, { monthlyGainCount: 10 },
    { lifetimeGainCount: 9.5 }, { marketGainCount: 8 }, { monthlyMarketGainCount: 1 },
    { periodKey: "2027-12" }, { timezone: "UTC" }, { monthlyGainTarget: 0 },
    { operationalRank: 99 }, { eligibleForNewEntry: true }]) {
    const f = fixture();
    const rows = f.statuses.map((s, i) => i ? s : { ...s, ...patch });
    assert.throws(() => monthlyReadRecoveryProof(f.run, f.incident, rows as typeof f.statuses, now), denied);
  }
  const f = fixture();
  assert.throws(() => monthlyReadRecoveryProof({ ...f.run, ath_period_key: "2025-12" }, f.incident, f.statuses, now), denied);
  assert.throws(() => monthlyReadRecoveryProof(f.run, f.incident, f.statuses.map(s => ({ ...s,
    goal: { ...s.goal!, period: "2027-01" } })), now), denied);
});

test("valid changed gains and strategy metadata alter the digest instead of pinning historical gains", () => {
  const f = fixture(), proof = monthlyReadRecoveryProof(f.run, f.incident, f.statuses, now);
  const changed = f.statuses.map((s, i) => i ? s : { ...s, lifetimeGainCount: 10, marketGainCount: 10, priorityGainCount: 10 });
  assert.notEqual(monthlyReadRecoveryProof(f.run, f.incident, changed, now), proof);
  assert.notEqual(monthlyReadRecoveryProof({ ...f.run, anchor_price: 97000 }, f.incident, f.statuses, now), proof);
  assert.notEqual(monthlyReadRecoveryProof({ ...f.run, config_snapshot: { ...f.run.config_snapshot,
    entry_grid_contexts: { price: { anchor: 97000, spacing: .02 } } } }, f.incident, f.statuses, now), proof);
});

test("captured JSONB calendar boundary without zero milliseconds equals the canonical instant only", () => {
  const f = fixture();
  const savedGoal = structuredClone(f.statuses[0].goal!);
  savedGoal.nextPeriodAt = savedGoal.nextPeriodAt.replace(".000Z", "Z");
  const run = { ...f.run, config_snapshot: { ...f.run.config_snapshot, slot_goal_state: savedGoal } };
  assert.match(monthlyReadRecoveryProof(run, f.incident, f.statuses, now), /^[a-f0-9]{64}$/);
  for (const changed of [{ ...savedGoal, nextPeriodAt: "2027-01-01T04:00:00.001Z" },
    { ...savedGoal, nextPeriodAt: "2027-01-01T04:00:01Z" }, { ...savedGoal, target: savedGoal.target + 1 },
    { ...savedGoal, anchorAt: "2026-10-02T08:00:00-04:00" }, { ...savedGoal, unexpected: true }])
    assert.throws(() => monthlyReadRecoveryProof({ ...run, config_snapshot: { ...run.config_snapshot,
      slot_goal_state: changed } }, f.incident, f.statuses, now), denied);
  assert.notEqual(monthlyReadRecoveryProof(run, f.incident, f.statuses, now),
    monthlyReadRecoveryProof(f.run, f.incident, f.statuses, now)); // Raw configuration still participates in the digest.
});
