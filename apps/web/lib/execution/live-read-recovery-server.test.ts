import * as capturedMonthly from "./monthly-read-recovery.ts";
import * as closedCycleMetadata from "./closed-cycle-metadata-recovery.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as slotTopology from "./engine-slot-topology.ts";
import ts from "typescript";
import { verifiedReadRecoveryAlert, isPermissionStateReadRecovery, assertPermissionReadRecoveryOrders,
  operatorRecoveryAlert, isAccountBudgetAlertRecovery, isCapitalAuditReadRecovery, isAuditEventRecovery, isFinalAuditAuthorityRecovery, isResetAuditReplayRecovery,
  isResetMilestoneReadRecovery, isLedgerTlsReadRecovery, isLedgerOriginReadRecovery, isLedgerOrderJsonReadRecovery, isAthProfileReadRecovery, isAthTickerReadRecovery, isRateLimitReadRecovery, isMonthlyPriorityAuditReplayRecovery,
  assertAuditEventRecoveryEvidence, isTradeSnapshotRecovery, isLegacyTradeSnapshotRecovery, legacyTradeSnapshotEntry,
  READ_RECOVERY_DIAGNOSTIC_KEYS, type ReadRecoveryAlert } from "./live-read-recovery.ts";
import { readLiveExposure } from "./live-exposure-read.ts";
import { completeLedgerRead } from "./complete-ledger-read.ts";
import { decodeCompactLedgerOrdersV4, knownLiveLedgerDictionarySha256, withLiveLedgerDictionaryScope } from "./live-ledger-dictionary-scope.ts";
import { boundedLedgerRead, observeLedgerRows, observeLedgerRecord, assertPhysicalLedger } from "./live-ledger-read.ts";
import * as readErrors from "./live-read-error.ts";
import { liveBnbFeeBalanceCheck } from "./live-bnb-fee-balance.ts";
import { resolveAccountBudgetAlert, AccountBudgetAlertResolutionError } from "./live-account-budget-alert.ts";
import { appendLiveAuditEvent, LiveAuditEventPersistError } from "./live-audit-event.ts";
import * as resetMilestone from "./live-reset-recovery.ts";
import { athProfileRecoveryProof } from "./ath-profile-read.ts";
import * as monthlyAudit from "./monthly-priority-audit.ts";
import { cumulativeSlotGoal } from "./cumulative-slot-goal.ts";
import { athTickerReadPath } from "./ath-ticker-read.ts";
import { proveUndispatchedRateLimitEntry } from "./rate-limit-read-recovery.ts";
import { isConfirmedFilledSnapshotRace } from "./live-order-snapshot-race.ts";

const known = { alert_key: "LIVE_RUN:run-a:CRITICAL", code: "COINOPS_LIVE_MONITOR_EXECUTOR_UNHEALTHY",
  first_seen_at: "2026-09-27T00:00:12.000Z", last_seen_at: "2026-09-27T00:00:12.000Z" };

test("trade snapshot recovery resumes only after two unchanged financial observations under lease", async () => {
  const seen = new Date(Date.now() - 60_000).toISOString();
  const exact = "COINOPS_LIVE_ORDER_RECONCILIATION_FAILED";
  const incident = { ...known, code: exact, first_seen_at: seen, last_seen_at: seen,
    details: { stage: "ARM_ENTRY", root_code: exact } };
  const base = { alerts: [[incident]], legacyTradeIncidentAt: seen, fullOpenPermission: true };
  const safe = fixture(base);
  const before = structuredClone([safe.slots, safe.orders]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.calls.filter(c => c === "trade-settlement-fill").length, 2);
  assert.equal(safe.calls.filter(c => c === "operator-dispatch-read").length, 2);
  assert.deepEqual([safe.slots, safe.orders], before);
  assert.ok(safe.writes.some(w => w.data.event_type === "LIVE_RESUMED"));
  const sold = fixture({ ...base, settledTradeTp: true });
  assert.equal((await sold.run()).status, "RESUMED");
  assert.equal(sold.calls.filter(c => c === "trade-settlement-fill").length, 4);
  for (const change of [{ missingTp: true }, { operatorPendingDispatch: true },
    { operatorLatePendingDispatch: true }, { lateTradeSettlementChange: true },
    { settledTradeTp: true, missingTradeTpCredit: true }]) {
    const blocked = fixture({ ...base, ...change });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
  const typed = fixture({ fullOpenPermission: true, alerts: [[{ ...incident, code: "COINOPS_LIVE_EXECUTOR_READ_STALE",
    details: { stage: "ARM_ENTRY", root_code: "COINOPS_LIVE_TRADE_SNAPSHOT_INCOMPLETE",
      read_path: "/v1/trades", read_attempts: 2, http_status: 200 } }]] });
  assert.equal((await typed.run()).status, "RESUMED");
  assert.equal(typed.calls.filter(c => c === "operator-dispatch-read").length, 2);
});

test("rate recovery proves the same never-dispatched plan twice, without financial writes or replacing its identity", async () => {
  const when = new Date(Date.now() - 60_000).toISOString();
  const incident = { ...known, first_seen_at: when, last_seen_at: when, code: "COINOPS_LIVE_ARM_ENTRY_FAILED",
    details: { stage: "ARM_ENTRY", root_code: "EXECUTOR_BINANCE_RATE_LIMITED" } };
  const base = { alerts: [[incident]], ratePrepared: true, caixetaLayout: true };
  const f = fixture(base), before = structuredClone([f.orders, f.slots]);
  assert.equal((await f.run()).status, "RESUMED");
  assert.deepEqual([f.orders, f.slots], before);
  assert.equal(f.calls.filter(c => c === "exact-prepared-order-read").length, 2);
  assert.equal(f.calls.filter(c => c === "operator-dispatch-read").length, 2);
  assert.equal(f.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_slot_accounts",
    "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(w.table)), false);
  assert.equal((f.writes.find(w => w.table === "robot_v1_live_events")?.data.details as Record<string, unknown>).source, "VERIFIED_READ_RECOVERY");
  const typed = fixture({ ...base, alerts: [[{ ...incident, code: "COINOPS_LIVE_EXECUTOR_READ_STALE",
    details: { ...incident.details, read_path: "/v1/state", read_attempts: 1, http_status: 503 } }]] });
  assert.equal((await typed.run()).status, "RESUMED");
  assert.equal(typed.calls.filter(c => c === "exact-prepared-order-read").length, 2);
  for (const change of [{ rateObserved: true }, { rateOrderChange: { submission_guarded_at: when } },
    { rateOrderChange: { executed_quantity: .001 } }, { rateDecisionChange: { dispatched_at: when } },
    { rateLateDecisionChange: { target_notional: 11 } }, { operatorPendingDispatch: true },
    { operatorLatePendingDispatch: true }, { operatorProofDenied: true }, { configPending: true },
    { missingTp: true }, { missingSlot: true }, { bulkStatus: "PENDING" }, { healthy: false }, { exposureCap: 5 }]) {
    const blocked = fixture({ ...base, ...change });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
  const cas = fixture({ ...base, alerts: [[incident], [{ ...incident, last_seen_at: new Date().toISOString() }]] });
  await assert.rejects(cas.run(), /INCIDENT_CHANGED/);
  assert.equal(cas.writes.some(w => w.data.kill_switch === false), false);
});

test("ATH read recovery proves the unchanged profile twice, preserves TP/BUY and settles dispatches", async () => {
  const incident = { ...known, code: "COINOPS_ATH_PROFILE_UNAVAILABLE",
    details: { root_code: "COINOPS_ATH_PROFILE_UNAVAILABLE", stage: "ATH_TRANSITION" } };
  const safe = fixture({ alerts: [[incident]], athRecovery: true, caixetaLayout: true });
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.calls.filter(c => c === "ath-profile-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "operator-dispatch-read").length, 2);
  assert.ok(safe.writes.some(w => w.data.kill_switch === false));
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_slot_accounts",
    "robot_v1_ath_profiles"].includes(w.table)), false);
  for (const change of [{ athDenied: true }, { athChanges: { normal_spacing_rate: .03 } },
    { athLateChanges: { updated_at: "2026-11-02T13:01:00Z" } },
    { athLateChanges: { trading_engine_id: "sibling" } }, { operatorPendingDispatch: true },
    { operatorLateUnsettledDecision: true }, { missingTp: true }, { bulkStatus: "PENDING" },
    { lateBulk: true }, { configPending: true }, { exposureCap: 5 }]) {
    const f = fixture({ alerts: [[incident]], athRecovery: true, caixetaLayout: true, ...change });
    await assert.rejects(f.run()); assert.equal(f.writes.some(w => w.data.kill_switch === false), false);
  }
  const cas = fixture({ alerts: [[incident], [{ ...incident, last_seen_at: "2026-11-02T13:00:00Z" }]],
    athRecovery: true, caixetaLayout: true });
  await assert.rejects(cas.run(), /INCIDENT_CHANGED/);
  assert.equal(cas.writes.some(w => w.data.kill_switch === false), false);
});

test("typed ATH ticker outage resumes automatically only after two fresh GETs, unchanged profile and financial proofs", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_EXECUTOR_READ_STALE", details: {
    root_code: "COINOPS_LIVE_ATH_PRICE_TIMEOUT", stage: "ATH_TRANSITION",
    read_path: athTickerReadPath("SOLUSDC"), http_status: null, read_attempts: 2 } };
  const options = { alerts: [[incident]], athRecovery: true, caixetaLayout: true };
  const safe = fixture(options);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.calls.filter(c => c === "ath-ticker-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "ath-profile-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "operator-dispatch-read").length, 2);
  const event = safe.writes.find(w => w.table === "robot_v1_live_events");
  assert.equal((event?.data.details as Record<string, unknown>).source, "VERIFIED_READ_RECOVERY");
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_slot_accounts",
    "robot_v1_ath_profiles"].includes(w.table)), false);
  for (const change of [{ tickerDeniedAt: 1 }, { tickerDeniedAt: 2 }, { tickerSymbol: "SOLUSDT" },
    { athDenied: true }, { athChanges: { regime: "POST_ATH" } },
    { athLateChanges: { updated_at: "2026-11-02T13:01:00Z" } },
    { operatorPendingDispatch: true }, { operatorLateUnsettledDecision: true }, { missingTp: true },
    { missingSlot: true }, { bulkStatus: "PENDING" }, { configPending: true }, { exposureCap: 5 }]) {
    const f = fixture({ ...options, ...change });
    await assert.rejects(f.run()); assert.equal(f.writes.some(w => w.data.kill_switch === false), false);
  }
  const cas = fixture({ ...options, alerts: [[incident], [{ ...incident,
    details: { ...incident.details, read_path: athTickerReadPath("SOLUSDT") } }]] });
  await assert.rejects(cas.run(), /INCIDENT_CHANGED/);
  assert.equal(cas.writes.some(w => w.data.kill_switch === false), false);
});

function fixture(options: { alerts?: Array<ReadRecoveryAlert[]>; healthy?: boolean; missingTp?: boolean;
  legacyTradeIncidentAt?: string; lateTradeSettlementChange?: boolean; settledTradeTp?: boolean; missingTradeTpCredit?: boolean;
  ratePrepared?: boolean; rateOrderChange?: Record<string, unknown>; rateDecisionChange?: Record<string, unknown>;
  rateLateDecisionChange?: Record<string, unknown>; rateObserved?: boolean;
  casLost?: boolean; lateFill?: boolean; registryDenied?: boolean; missingSlot?: boolean; duplicateSlot?: boolean;
  ledgerDenied?: boolean; monthlyFailure?: boolean; configPending?: boolean; bulkStatus?: string;
  lateBulk?: boolean; bulkDenied?: boolean; configCasLost?: boolean;
  permissionRecovery?: boolean; fullOpenPermission?: boolean; permissionOrderStatus?: string; permissionRecentOrder?: boolean;
  permissionResidentQuantity?: number; permissionResidentPrice?: number;
  permissionRecentDecision?: boolean; permissionUnsettledDecision?: boolean;
  permissionPendingDispatch?: boolean; permissionProofDenied?: boolean;
  permissionLateDecision?: boolean; permissionLateDispatch?: boolean; permissionLateFill?: boolean; permissionLateTopology?: boolean;
  permissionSiblingOrder?: boolean; permissionExpectedCutoff?: string;
  protectedFill?: { at: string; tpStatus?: "NEW" | "FILLED"; missingArchive?: boolean; badFill?: boolean;
    staleReconciliation?: boolean; badAck?: boolean; ambiguousArchive?: boolean; extraBuy?: boolean };
  bnbFree?: number; staleBnb?: boolean; unknownBnb?: boolean; runStatus?: "ACTIVE" | "PAUSED";
  operatorRecovery?: boolean; operatorPendingDispatch?: boolean; operatorUnsettledDecision?: boolean;
  operatorLatePendingDispatch?: boolean; operatorLateUnsettledDecision?: boolean;
  operatorProofDenied?: boolean; operatorOrderStatus?: string; operatorExecutedQuantity?: number;
  operatorClientOrderId?: string; caixetaLayout?: boolean; exposureCap?: number;
  exposureCountMissing?: boolean; readPathAddedAtCas?: boolean;
  budgetMetadataRecovery?: boolean; budgetAlertDeferred?: boolean;
  capitalAuditRecovery?: boolean; capitalAuditReadDenied?: boolean; capitalAuditIncomplete?: boolean;
  capitalAuditPendingPlan?: boolean; auditEventRecovery?: boolean; auditProofDenied?: boolean;
  auditProofMissing?: boolean; auditEventChanges?: Record<string, unknown>;
  auditEventLateChanges?: Record<string, unknown>; resetReplayRecovery?: boolean; leaseAuditSuccessor?: boolean; authorityAuditSuccessor?: boolean;
  authorityResetPending?: boolean; authorityResetLatePending?: boolean; authorityResetDenied?: boolean; authorityChildSuccessor?: boolean;
  resetMilestoneChanges?: Record<string, unknown>; resetMilestoneLateChanges?: Record<string, unknown>;
  resetMilestoneMissing?: boolean; resetMilestoneDenied?: boolean;
  predecessorChanges?: Record<string, unknown>; successorChanges?: Record<string, unknown>;
  secondSuccessor?: boolean; lineageDenied?: boolean; lineageLateChanges?: boolean;
  lineageNeverSettles?: boolean; milestoneLeaseLost?: boolean;
  athRecovery?: boolean; athDenied?: boolean; athChanges?: Record<string, unknown>;
  tickerDeniedAt?: number; tickerSymbol?: string;
  athLateChanges?: Record<string, unknown>; monthlyAuditRecovery?: boolean; monthlyEventMissing?: boolean;
  monthlyEventDenied?: boolean; monthlyEventChanges?: Record<string, unknown>; monthlyEventLateChanges?: Record<string, unknown>;
  watchdogAuditFailed?: boolean } = {}) {
  const calls: string[] = [];
  const writes: Array<{ table: string; data: Record<string, unknown>; filters: Record<string, unknown> }> = [];
  const recoveryAudits: unknown[] = [];
  const scope = { product_id: "product", tenant_id: "tenant", user_id: "user", operator_id: "operator",
    exchange_account_id: "account-a", trading_engine_id: "engine-a", symbol: "SOLBRL", quote_asset: "BRL" };
  const eventScope = Object.fromEntries(["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id",
    "trading_engine_id", "quote_asset"].map(key => [key, scope[key as keyof typeof scope]]));
  const now = Date.now();
  const goal = cumulativeSlotGoal({ policy: "CUMULATIVE_LIFETIME_V1", anchor_at: "2026-10-01T04:00:00Z",
    schedule: [{ effective_period: "2026-10", monthly_target: 2, source: "BASELINE" }] }, new Date(now));
  const monthlyCheckpoint = { policy: "MONTHLY_GAINS_V1", goal, period: goal.period, previous_period: goal.period,
    observed_at: new Date(now - 86_400_000).toISOString(), reanchored: false, levels_preserved: true,
    slot_count: 25, primary: 0, reserve: 0 };
  const run = { ...scope, id: "run-a", asset: "SOL", config_version: 3, gain_rate: .055,
    entry_regime: "NORMAL", entry_spacing: .015, ath_transition_key: null,
    status: options.runStatus ?? "ACTIVE", strategy_version: "fixture-v1",
    last_error: null, last_reconciled_at: new Date(now - (options.auditEventRecovery ? 1_000 : 0)).toISOString(), lease_owner: "lease",
    created_at: new Date(now - 86_400_000).toISOString(), slot_count: 25, ath_period_key: goal.period,
    config_snapshot: options.athRecovery ? { gain_rate: .055, normal_spacing_rate: .015, post_ath_spacing_rate: .03,
      regime: "NORMAL", source_config_version: 3, ath_price: 296, ath_source: "CONFIRMED_HISTORY" } : {},
    previous_run_id: options.resetReplayRecovery || options.authorityAuditSuccessor || options.leaseAuditSuccessor ? "64b267d0-3897-4783-a07e-69c427472f81" : null,
    reset_idempotency_key: options.resetReplayRecovery || options.authorityAuditSuccessor ? "RESET:64b267d0-3897-4783-a07e-69c427472f81:owned:old-final-tp" : null };
  if (options.monthlyAuditRecovery) Object.assign(run.config_snapshot, { slot_goal_state: goal,
    monthly_priority_rollover: { ...monthlyCheckpoint, observed_at: new Date(now).toISOString() } });
  const engine = { ...scope, id: "engine-a", hard_cap_quote: options.exposureCap ?? 275, base_asset: "SOL", status: "ACTIVE",
    ath_reference_symbol: options.tickerSymbol ?? "SOLUSDC",
    environment: "REAL", executor_shard_id: "executor-02", engine_kill_switch: true,
    global_kill_switch: false, account_kill_switch: false, strategy_config_pending: options.configPending ?? false };
  const slots = Array.from({ length: 25 }, (_, index) => ({ ...scope, id: `slot-${index}`, run_id: run.id,
    entry_state: options.fullOpenPermission || index < (options.caixetaLayout ? 7 : 1) ? "OPEN" : "PLANNED",
    slot_number: index + 1, position_quantity: options.fullOpenPermission || index < (options.caixetaLayout ? 7 : 1) ? 1 : 0,
    position_committed_brl: index < (options.caixetaLayout ? 7 : 1) ? 10 : 0 }));
  const accounts = slots.map((slot) => ({ ...slot, balance_brl: 11, gain_count: 0 }));
  if (options.missingSlot) slots.pop();
  if (options.duplicateSlot) slots[24].slot_number = slots[0].slot_number;
  const orders = [{ ...scope, id: "order-tp", run_id: run.id, slot_id: "slot-0", side: "SELL",
    status: options.operatorOrderStatus ?? "NEW",
    client_order_id: options.operatorClientOrderId ?? "owned:tp", exchange_order_id: "tp-a" as string | null,
    submission_guarded_at: known.last_seen_at as string | null,
    executed_quantity: options.operatorExecutedQuantity ?? 0, cumulative_quote: 0, reserved_notional_brl: 0, trades_reconciled: false,
    price: 650, requested_quantity: 1, created_at: "2026-09-25T00:00:00Z" }];
  if (options.caixetaLayout) {
    for (let index = 1; index < 7; index++) orders.push({ ...orders[0], id: `order-tp-${index + 1}`,
      slot_id: `slot-${index}`, client_order_id: `owned:tp-${index + 1}`, exchange_order_id: `tp-${index + 1}` });
    orders.push({ ...orders[0], id: "order-next-buy", slot_id: "slot-7", side: "BUY", price: 630,
      client_order_id: "owned:next-buy-8", exchange_order_id: "next-buy-8", reserved_notional_brl: 10 });
  }
  if (options.ratePrepared) {
    Object.assign(orders[orders.length - 1], { status: "PREPARED", purpose: "ENTRY", slot_number: 8, operation_sequence: 1,
      requested_quantity: .01, requested_quote: null, reserved_notional_brl: 6.3,
      strategy_decision_id: "decision-buy-8", exchange_order_id: null, submission_guarded_at: null,
      account_order_unsent_receipt: null, fee_base: 0, fee_quote: 0, fee_other: [],
      created_at: new Date(now - 70_000).toISOString(), ...options.rateOrderChange });
    Object.assign(slots[7], { entry_state: "ARMED", operation_sequence: 1, target_buy_price: 630 });
  }
  if (options.permissionRecovery) orders.push({ ...orders[0], id: "order-buy", side: "BUY", price: 630,
    client_order_id: "owned:buy", exchange_order_id: "buy-a", slot_id: "slot-1",
    status: options.permissionOrderStatus ?? "NEW",
    trading_engine_id: options.permissionSiblingOrder ? "engine-b" : "engine-a",
    created_at: options.permissionRecentOrder ? "2026-09-27T00:00:00Z" : orders[0].created_at });
  if (options.fullOpenPermission) for (let index = 1; index < 25; index++) orders.push({ ...orders[0],
    id: `order-tp-${index + 1}`, slot_id: `slot-${index}`, client_order_id: `owned:tp-${index + 1}`,
    exchange_order_id: `tp-${index + 1}` });
  if (options.legacyTradeIncidentAt) {
    const incidentTime = Date.parse(options.legacyTradeIncidentAt);
    Object.assign(orders[0], { purpose: "TP", operation_sequence: 1,
      strategy_decision_id: "decision-tp", created_at: new Date(incidentTime + 5_000).toISOString() });
    Object.assign(slots[0], { operation_sequence: 1 });
    const entry = { ...orders[0], id: "entry", side: "BUY", client_order_id: "owned:entry", exchange_order_id: "123",
      status: "FILLED", executed_quantity: 1, price: 630, cumulative_quote: 630, trades_reconciled: true,
      created_at: new Date(incidentTime - 1_000).toISOString() };
    orders.push(Object.assign(entry, { purpose: "ENTRY", strategy_decision_id: "decision-entry" }));
    if (options.settledTradeTp) {
      Object.assign(orders[0], { status: "FILLED", executed_quantity: 1, cumulative_quote: 650, trades_reconciled: true });
      Object.assign(slots[0], { operation_sequence: 2, entry_state: "PLANNED", entry_origin: "REENTRY",
        position_quantity: 0, position_committed_brl: 0,
        last_credited_sell_client_order_id: options.missingTradeTpCredit ? null : "owned:tp" });
    }
  }
  const protectedFill = options.protectedFill;
  const afterProtection = (offset: number) => new Date(Date.parse(protectedFill!.at) + offset).toISOString();
  const protectedBuy = { ...orders[0], id: "old-entry", client_order_id: "owned:old-entry",
    exchange_order_id: "101", slot_id: "slot-1", operation_sequence: 1, side: "BUY", purpose: "ENTRY",
    status: "FILLED", price: 630, executed_quantity: 1, cumulative_quote: 630, trades_reconciled: true };
  const protectedTp = { ...orders[0], id: "later-tp", client_order_id: "owned:later-tp",
    exchange_order_id: "102", slot_id: "slot-1", operation_sequence: 1, side: "SELL", purpose: "TP",
    status: protectedFill?.tpStatus ?? "FILLED", price: 650, executed_quantity: 1, cumulative_quote: 650,
    trades_reconciled: true, strategy_decision_id: "protection-decision" };
  if (protectedFill) {
    if (protectedFill.staleReconciliation) run.last_reconciled_at = protectedFill.at;
    orders.push({ ...protectedBuy, created_at: afterProtection(-180_000), submission_guarded_at: afterProtection(-175_000) });
    Object.assign(protectedTp, { created_at: afterProtection(5_000), submission_guarded_at: afterProtection(6_000) });
    if (protectedTp.status === "NEW") {
      Object.assign(protectedTp, { executed_quantity: 0, cumulative_quote: 0, trades_reconciled: false });
      Object.assign(slots[1], { entry_state: "OPEN", position_quantity: 1, operation_sequence: 1 });
    }
    orders.push(protectedTp);
    orders.push({ ...orders[0], id: "old-unsent", client_order_id: "owned:old-unsent", side: "BUY", status: "CANCELED",
      trades_reconciled: true, exchange_order_id: null, submission_guarded_at: protectedFill.ambiguousArchive ? known.last_seen_at : null });
    if (protectedFill.extraBuy) orders.push({ ...orders[0], id: "open-buy", client_order_id: "owned:open-buy",
      exchange_order_id: "103", side: "BUY", slot_id: "slot-2" });
  }
  let alertReads = 0;
  let bulkReads = 0;
  let operatorIntentReads = 0;
  let operatorDispatchReads = 0;
  let auditProofReads = 0;
  let resetMilestoneReads = 0;
  let lineageReads = 0;
  let authorityResetReads = 0;
  let athReads = 0;
  let monthlyEventReads = 0;
  const settledProof = options.ratePrepared || options.operatorRecovery || options.budgetMetadataRecovery || options.capitalAuditRecovery || options.athRecovery
    || options.auditEventRecovery || options.alerts?.some(group => group.some(alert =>
      isLedgerTlsReadRecovery(alert.code, alert.details) || isLedgerOriginReadRecovery(alert.code, alert.details) || isLedgerOrderJsonReadRecovery(alert.code, alert.details)
        || isTradeSnapshotRecovery(alert.code, alert.details)));
  const service = { rpc(name: string, input: Record<string, string>, flags: { get: boolean }) {
    assert.equal(name, "read_live_ledger_snapshot_compact_v4"); assert.equal(flags.get, true);
    assert.deepEqual(input, { p_run_id: run.id, p_tenant_id: scope.tenant_id, p_engine_id: scope.trading_engine_id });
    return { abortSignal: async () => options.ledgerDenied
      ? { data: null, error: { code: "42501" }, status: 403 }
      : { data: { slots, orders: orders.map(row => ({ ...row, config_snapshot_ref: 0 })),
        accounts, transport_version: 4, dictionary_sha256: "a".repeat(64), dictionary_unchanged: false, dictionary_scope: { run_id: run.id, tenant_id: scope.tenant_id, trading_engine_id: scope.trading_engine_id }, order_configs: [[null, null, null]], price_sources: [], priority_assignments: [] }, error: null, status: 200 } };
  }, from(table: string) {
    const filters: Record<string, unknown> = {};
    let mutation: Record<string, unknown> | null = null;
    let page: [number, number] | null = null;
    let exactCount = false;
    const response = (singular = false) => {
      if (mutation) writes.push({ table, data: mutation, filters: { ...filters } });
      let data: unknown;
      if (table === "robot_v1_live_alerts" && !mutation) {
        for (const key of ["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id", "trading_engine_id"])
          assert.equal(filters[key], scope[key as keyof typeof scope]);
        if (filters.alert_key === "LIVE_RUN:run-a:ACCOUNT_ORDER_BUDGET") {
          // Metadata housekeeping is a separate exact key, not another read
          // of the active CRITICAL incident used by the recovery CAS.
          calls.push("budget-alert-read");
          data = options.budgetAlertDeferred ? [{ ...scope, id: "budget-warning",
            alert_key: "LIVE_RUN:run-a:ACCOUNT_ORDER_BUDGET", code: "COINOPS_ACCOUNT_ORDER_BUDGET_UNKNOWN",
            first_seen_at: known.first_seen_at, last_seen_at: known.last_seen_at, resolved_at: null,
            details: { run_id: run.id, side: "BUY", client_order_id: "owned:missing-held-buy" } }] : [];
        } else {
          calls.push("alert-read");
          assert.equal(filters.severity, "CRITICAL");
          assert.equal(filters.resolved_at, null);
          const variants = options.alerts ?? [[known]];
          data = variants[Math.min(alertReads++, variants.length - 1)];
        }
      } else if (table === "robot_v1_live_alerts") data = options.casLost || options.readPathAddedAtCas
        && filters["details->>read_path"] === null ? [] : [{ id: "incident" }];
      else if (table === "robot_v1_live_runs") {
        if (!mutation && (options.resetReplayRecovery || options.authorityAuditSuccessor) && (filters.id === run.previous_run_id || filters.previous_run_id)) {
          if (options.authorityAuditSuccessor && filters.previous_run_id === run.id) {
            calls.push("authority-child-read"); return { data: options.authorityChildSuccessor ? [{ id: "unexpected-child" }] : [], error: null };
          }
          for (const key of ["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id", "trading_engine_id", "quote_asset"])
            assert.equal(filters[key], scope[key as keyof typeof scope]);
          lineageReads++; calls.push(filters.previous_run_id ? "successor-proof-read" : "predecessor-proof-read");
          if (options.lineageDenied) return { data: null, error: { code: "42501" }, status: 403 };
          if (options.lineageNeverSettles) return new Promise<never>(() => {});
          data = filters.previous_run_id ? [{ ...run, ...options.successorChanges,
            ...(options.lineageLateChanges && lineageReads > 2 ? { status: "PAUSED" } : {}) },
            ...(options.secondSuccessor ? [{ ...run, id: "another-successor" }] : [])]
            : [{ ...run, id: run.previous_run_id, status: "COMPLETED", previous_run_id: null,
              created_at: new Date(now - 172_800_000).toISOString(), completed_at: run.created_at,
              ...options.predecessorChanges }];
          return { data, error: null };
        }
        if (mutation?.lease_owner) calls.push("lease-claimed");
        if (mutation?.lease_until && !mutation.lease_owner && options.milestoneLeaseLost && resetMilestoneReads > 0)
          return { data: null, error: null };
        data = singular ? { ...run, ...mutation } : [{ ...run, ...mutation }];
      } else if (table === "operators") data = scope;
      else if (table === "robot_v1_live_preparations") data = { ...scope, id: "prep", live_enabled: true,
        kill_switch: mutation?.kill_switch ?? true, max_total_exposure_brl: 275 };
      else if (table === "trading_engines") data = options.configCasLost && mutation?.kill_switch === false
        ? null : singular ? engine : [engine];
      else if (table === "strategy_bulk_engine_updates") {
        assert.equal(filters.trading_engine_id, "engine-a");
        assert.equal(filters.exchange_account_id, "account-a");
        assert.equal(filters.operator_id, "operator");
        assert.deepEqual(filters.status, ["PENDING", "APPLYING", "BLOCKED_SAFE"]);
        // No run filter: another run's queued edit must still prevent resume.
        assert.equal(filters.run_id, undefined);
        bulkReads++;
        data = options.bulkStatus || options.lateBulk && bulkReads > 1 ? [{ id: "edit" }] : [];
      }
      else if (table === "robot_v1_live_slots") data = slots;
      else if (table === "robot_v1_live_slot_accounts") data = accounts;
      else if (table === "robot_v1_live_fills") data = options.lateFill ? [{ order_id: "filled-order",
        filled_at: "2026-09-27T00:00:11.000Z", collected_at: "2026-09-27T00:00:30.000Z" }] : [];
      else if (table === "robot_v1_live_orders") data = filters.id ? [{ id: "filled-order",
        client_order_id: "owned:filled-tp", status: "FILLED", trades_reconciled: true }] : orders;
      else if (table === "robot_v1_strategy_decisions" || table === "account_order_budget_reservations") {
        calls.push(settledProof
          ? table === "robot_v1_strategy_decisions" ? "operator-intent-read" : "operator-dispatch-read"
          : table === "robot_v1_strategy_decisions" ? "permission-intent-read" : "permission-dispatch-read");
        assert.equal(filters.trading_engine_id, "engine-a");
        assert.equal(filters.exchange_account_id, "account-a");
        assert.equal(filters.operator_id, "operator");
        if (table === "robot_v1_strategy_decisions" && Array.isArray(filters.action_type) && filters.action_type[0] === "COMPLETE_CYCLE") {
          calls.push("authority-reset-intent-read"); authorityResetReads++;
          assert.deepEqual(filters.cycle_id, [run.previous_run_id, run.id]);
          assert.deepEqual(filters.action_type, ["COMPLETE_CYCLE", "REANCHOR"]);
          assert.equal(filters.environment, "REAL"); assert.equal(filters.or, "result.neq.COMPLETED,result.is.null");
          return { data: options.authorityResetDenied ? null
            : options.authorityResetPending || options.authorityResetLatePending && authorityResetReads > 1 ? [{ id: "pending-reset" }] : [],
            error: options.authorityResetDenied ? { code: "42501" } : null };
        }
        assert.equal(filters.cycle_id, undefined, "another run's unsettled dispatch must not be hidden");
        if (table === "robot_v1_strategy_decisions") {
          assert.equal(filters.environment, "REAL");
          assert.deepEqual(filters.action_type, ["OPEN_INITIAL_MARKET", "OPEN_ENTRY_MARKET", "CREATE_TP", "ARM_NEXT_BUY", "CANCEL_REPLACE_NEXT_BUY"]);
          if (settledProof) {
            operatorIntentReads++;
            assert.equal(filters.or, "result.neq.COMPLETED,result.is.null");
            data = options.operatorUnsettledDecision || options.operatorLateUnsettledDecision && operatorIntentReads > 1
              ? [{ id: "unsettled-decision" }] : [];
            if (options.ratePrepared) data = [{ ...scope, decision_id: "decision-buy-8", environment: "REAL", cycle_id: run.id,
              slot_id: "slot-7", operation_sequence: 1, action_type: "ARM_NEXT_BUY", expected_next_state: "ARMED", result: "PENDING",
              dispatched_at: null, exchange_ack_at: null, completed_at: null, target_price: 630, target_notional: 10,
              created_at: new Date(now - 71_000).toISOString(), ...options.rateDecisionChange,
              ...(operatorIntentReads > 1 ? options.rateLateDecisionChange : {}) }];
          } else {
            operatorIntentReads++;
            const cutoff = protectedFill ? afterProtection(-90_000) : options.permissionExpectedCutoff ?? "2026-09-26T23:58:42.000Z";
            assert.equal(filters.or, `created_at.gte.${cutoff},dispatched_at.gte.${cutoff},result.neq.COMPLETED,result.is.null`);
            const other = options.permissionRecentDecision || options.permissionUnsettledDecision
              || options.permissionLateDecision && operatorIntentReads > 1;
            data = [...(protectedFill ? [{ decision_id: "protection-decision", cycle_id: run.id, slot_id: "slot-1",
              operation_sequence: 1, action_type: "CREATE_TP", result: "COMPLETED",
              exchange_ack_at: protectedFill.badAck ? null : afterProtection(6_000) }] : []),
            ...(other ? [{ id: "unsettled-decision" }] : [])];
          }
        } else {
          assert.equal(filters.acknowledged_at, null);
          if (settledProof) {
            operatorDispatchReads++;
            data = options.operatorPendingDispatch || options.operatorLatePendingDispatch && operatorDispatchReads > 1
              ? [{ client_order_id: "uncertain-dispatch" }] : [];
          } else {
            operatorDispatchReads++;
            data = options.permissionPendingDispatch || options.permissionLateDispatch && operatorDispatchReads > 1
              ? [{ client_order_id: "uncertain-dispatch" }] : [];
          }
        }
        if (options.permissionProofDenied || options.operatorProofDenied)
          return { data: null, error: { code: "42501" }, status: 403 };
      }
      else if (table === "account_quote_caps") data = { ...scope, hard_cap_quote: 275 };
      else if (table === "robot_v1_live_events") {
        if (!mutation) {
          if (filters.event_type === "MONTHLY_GRID_REPAIRED" && protectedFill) {
            calls.push("archive-proof");
            assert.equal(filters.run_id, run.id);
            assert.equal(filters.trading_engine_id, "engine-a");
            assert.deepEqual(filters.event_key, ["MONTHLY_GRID_REPAIRED:old-unsent"]);
            return { data: protectedFill.missingArchive ? [] : [{ event_key: "MONTHLY_GRID_REPAIRED:old-unsent",
              observed_at: afterProtection(-180_000), details: { order_id: "old-unsent",
                client_order_id: "owned:old-unsent", source: "PROVEN_NEVER_SUBMITTED" } }], error: null };
          }
          if (filters.event_type === "MONTHLY_PRIORITY_REFRESHED") {
            calls.push("monthly-priority-audit-read"); monthlyEventReads++;
            for (const key of Object.keys(eventScope)) assert.equal(filters[key], eventScope[key]);
            assert.equal(filters.run_id, run.id); assert.equal(filters.event_key, monthlyAudit.monthlyPriorityEventKey(goal.period, goal));
            if (options.monthlyEventDenied) return { data: null, error: { code: "42501" }, status: 403 };
            return { data: options.monthlyEventMissing ? [] : [{ ...eventScope, run_id: run.id,
              event_key: filters.event_key, event_type: "MONTHLY_PRIORITY_REFRESHED", slot_number: null,
              observed_at: new Date(now - 86_399_999).toISOString(), details: structuredClone(monthlyCheckpoint),
              ...options.monthlyEventChanges, ...(monthlyEventReads > 1 ? options.monthlyEventLateChanges : {}) }], error: null };
          }
          if (filters.event_key === `RESET_RECOVERED:${run.previous_run_id}`) {
            calls.push("reset-milestone-read"); resetMilestoneReads++;
            for (const key of ["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id", "trading_engine_id", "quote_asset"])
              assert.equal(filters[key], scope[key as keyof typeof scope]);
            assert.equal(filters.run_id, run.id);
            if (options.resetMilestoneDenied) return { data: null, error: { code: "42501" }, status: 403 };
            return { data: options.resetMilestoneMissing ? [] : [{ ...eventScope, run_id: run.id,
              event_key: `RESET_RECOVERED:${run.previous_run_id}`, event_type: "RESET_RECOVERED", slot_number: null,
              observed_at: new Date(now - 86_399_000).toISOString(),
              details: { previous_run_id: run.previous_run_id, open_positions: 1, resident_buy_count: 1 },
              ...options.resetMilestoneChanges, ...(resetMilestoneReads > 1 ? options.resetMilestoneLateChanges : {}) }], error: null, status: 200 };
          }
          if (filters.event_type === "RECONCILED") {
            calls.push("audit-checkpoint-read"); auditProofReads++;
            for (const key of ["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id", "trading_engine_id", "quote_asset"])
              assert.equal(filters[key], scope[key as keyof typeof scope]);
            assert.equal(filters.run_id, run.id);
            assert.ok(filters.observed_after && filters.observed_before);
            if (options.auditProofDenied) return { data: null, error: { code: "42501" }, status: 403 };
            data = options.auditProofMissing ? null : { ...scope, run_id: run.id,
              event_key: `RECONCILED:${new Date(now - 2_000).toISOString().slice(0, 16)}`,
              event_type: "RECONCILED", slot_number: null, observed_at: new Date(now - 2_000).toISOString(),
              details: { next: "KILL_SWITCH", strategy_version: run.strategy_version },
              ...options.auditEventChanges, ...(auditProofReads > 1 ? options.auditEventLateChanges : {}) };
            return { data, error: null };
          }
          calls.push("capital-audit-read");
          for (const key of ["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id", "trading_engine_id"])
            assert.equal(filters[key], scope[key as keyof typeof scope]);
          assert.equal(filters.run_id, run.id);
          assert.deepEqual(filters.event_type, ["NEXT_BUY_CAPITAL_REFRESH_PLANNED", "NEXT_BUY_CAPITAL_REFRESH_CONFIRMED"]);
          if (options.capitalAuditReadDenied) return { data: null, error: { code: "42501" }, status: 403 };
          data = options.capitalAuditIncomplete ? null : options.capitalAuditPendingPlan ? [{ ...scope,
            id: "pending-plan", run_id: run.id, event_type: "NEXT_BUY_CAPITAL_REFRESH_PLANNED", slot_number: 8,
            observed_at: "2026-10-15T14:22:00Z", details: { refresh_key: "fill-race-plan" } }] : [];
        } else data = {};
      }
      else assert.fail(`Unexpected table ${table}`);
      if (exactCount && Array.isArray(data)) data = data.filter(row => Object.entries(filters).every(([key, value]) =>
        Array.isArray(value) ? value.includes(row[key]) : row[key] === value));
      const count = Array.isArray(data) ? data.length : undefined;
      if (page && Array.isArray(data)) data = data.slice(page[0], page[1] + 1);
      if (options.bulkDenied && table === "strategy_bulk_engine_updates")
        return { data: null, error: { code: "42501" }, status: 403 };
      return options.ledgerDenied && table === "robot_v1_live_slots"
        ? { data: null, error: { code: "42501" }, status: 403 } : { data, error: null,
          ...(exactCount ? { count: options.exposureCountMissing ? null : count } : {}) };
    };
    const chain = {
      select: (_columns?: string, options?: { count?: string }) => {
        exactCount = options?.count === "exact"; return chain;
      }, eq: (key: string, value: unknown) => { filters[key] = value; return chain; },
      is: (key: string, value: unknown) => { filters[key] = value; return chain; },
      in: (key: string, value: unknown) => { filters[key] = value; return chain; },
      gte: () => chain, lte: (key: string, value: unknown) => { if (key === "observed_at") filters.observed_before = value; return chain; }, limit: () => chain,
      or: (value: string) => { filters.or = value; return chain; },
      gt: (key: string, value: unknown) => { if (key === "observed_at") filters.observed_after = value; return chain; }, order: () => chain, abortSignal: () => chain,
      range: (start: number, end: number) => { page = [start, end]; return chain; },
      update: (data: Record<string, unknown>) => { mutation = data; return chain; },
      upsert: (data: Record<string, unknown>) => { mutation = data; return chain; },
      single: async () => response(true), maybeSingle: async () => response(true),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(response()).then(resolve),
    };
    return chain;
  } };
  let tickerReads = 0;
  const dependencies: Record<string, unknown> = {
    "./monthly-read-recovery": capturedMonthly,
    "./closed-cycle-metadata-recovery": closedCycleMetadata,
    "../coinops-watchdog/watchdog-recovery-audit": { recordVerifiedReadRecovery: async (_service: unknown, identity: unknown) => {
      assert.ok(writes.some(write => write.data.event_type === "LIVE_RESUMED"));
      assert.ok(!writes.some(write => write.table === "robot_v1_live_runs" && write.data.lease_owner === null));
      recoveryAudits.push(identity);
      return options.watchdogAuditFailed ? "AUDIT_FAILED" : "RECORDED";
    } },
    "./live-ledger-dictionary-scope": { decodeCompactLedgerOrdersV4, knownLiveLedgerDictionarySha256, withLiveLedgerDictionaryScope },
    "./live-order-snapshot-race": { isConfirmedFilledSnapshotRace },
    "./ath-ticker-read": { athTickerReadPath, readAthTickerPrice: async () => {
      calls.push("ath-ticker-read"); tickerReads++;
      if (options.tickerDeniedAt === tickerReads) throw new Error("COINOPS_LIVE_ATH_PRICE_TIMEOUT");
      return { symbol: "SOLUSDC", price: 100, observedAt: new Date().toISOString() };
    } },
    "./ath-profile-read": { athProfileRecoveryProof },
    "./ath-profile-server": { loadAthProfile: async () => {
      calls.push("ath-profile-read"); athReads++;
      if (options.athDenied) throw new Error("COINOPS_LIVE_LEDGER_READ_FAILED");
      return { ...scope, asset: "SOL", id: "profile", environment: "REAL", config_version: 3,
        gain_rate: .055, normal_spacing_rate: .015, post_ath_spacing_rate: .03, regime: "NORMAL",
        transition_key: null, next_config_version: null, next_gain_rate: null, next_normal_spacing_rate: null,
        next_post_ath_spacing_rate: null, ath_price: 296, ath_source: "CONFIRMED_HISTORY",
        updated_at: "2026-11-02T13:00:00Z", ...options.athChanges, ...(athReads > 1 ? options.athLateChanges : {}) };
    } },
    "./engine-slot-topology": slotTopology,
    "./live-account-budget-alert": { resolveAccountBudgetAlert, AccountBudgetAlertResolutionError },
    "./live-audit-event": { appendLiveAuditEvent, LiveAuditEventPersistError },
    "./live-reset-recovery": resetMilestone,
    "./monthly-priority-audit": monthlyAudit,
    "./live-exposure-read": { readLiveExposure }, "./complete-ledger-read": { completeLedgerRead },
    "./live-ledger-read": { boundedLedgerRead, observeLedgerRows, observeLedgerRecord, assertPhysicalLedger },
    "./live-read-error": readErrors,
    "./rate-limit-read-recovery": { proveUndispatchedRateLimitEntry },
    "./live-bnb-fee-balance": { liveBnbFeeBalanceCheck },
    "node:crypto": { randomUUID: () => "lease", createHash },
    "./live-read-recovery": { verifiedReadRecoveryAlert, isPermissionStateReadRecovery, assertPermissionReadRecoveryOrders,
      operatorRecoveryAlert, isAccountBudgetAlertRecovery, isCapitalAuditReadRecovery, isAuditEventRecovery, isFinalAuditAuthorityRecovery, isResetAuditReplayRecovery,
      isResetMilestoneReadRecovery, isLedgerTlsReadRecovery, isLedgerOriginReadRecovery, isLedgerOrderJsonReadRecovery, isAthProfileReadRecovery, isAthTickerReadRecovery, isRateLimitReadRecovery, isMonthlyPriorityAuditReplayRecovery,
      assertAuditEventRecoveryEvidence, isTradeSnapshotRecovery, isLegacyTradeSnapshotRecovery, legacyTradeSnapshotEntry,
      READ_RECOVERY_DIAGNOSTIC_KEYS },
    "../supabase/env": { getSupabaseDataSchema: () => "coinops", getCoinOpsServiceTenantId: () => "tenant" },
    "../supabase/service-role": { createServiceRoleClient: () => service },
    "./operator-context-server": { resolveOperatorEngine: async () => {
      if (options.registryDenied) throw new Error("COINOPS_OPERATOR_SCOPE_DENIED");
      return engine;
    } },
    "./operator-context": { assertRowEngine: (row: Record<string, unknown>) => {
      assert.equal(row.trading_engine_id, "engine-a"); assert.equal(row.exchange_account_id, "account-a");
    } },
    "./strategy-engine": { STRATEGY_VERSION: "fixture-v1" },
    "./monthly-slot-server": { loadMonthlySlotStatuses: async () => {
      if (options.monthlyFailure) throw new Error("COINOPS_MONTHLY_GAIN_LEDGER_MISMATCH");
      return options.monthlyAuditRecovery ? [{ goal }] : [];
    } },
    "./live-executor-health": { loadLiveEngineExecutorStatus: async () => {
      calls.push("health"); return { gate: options.healthy === false ? "ATTENTION" : "LIVE_EXECUTOR_PROTECTED" };
    } },
    "./live-executor-transport": { readLiveExecutorTrades: async (_run: unknown, client: string, exchangeId: string) => {
      if (options.legacyTradeIncidentAt) {
        calls.push("trade-settlement-fill");
        const buy = client === "owned:entry";
        assert.equal(client, buy ? "owned:entry" : "owned:tp");
        assert.equal(exchangeId, buy ? "123" : "tp-a");
        const price = buy ? 630 : 650;
        const changed = options.lateTradeSettlementChange && calls.filter(c => c === "trade-settlement-fill").length === 2;
        return { order: { orderId: exchangeId, clientOrderId: client, symbol: scope.symbol, side: buy ? "BUY" : "SELL",
          status: "FILLED", executedQuantity: 1, cumulativeQuoteQuantity: price, price },
        trades: [{ id: changed ? "789" : buy ? "456" : "322", quantity: 1, quoteQuantity: price, isBuyer: buy,
          filledAt: new Date(Date.parse(options.legacyTradeIncidentAt) + (buy ? 0 : 6_000)).toISOString() }] };
      }
      calls.push("protection-fill-read");
      const order = [protectedBuy, protectedTp].find(row => row.client_order_id === client && row.exchange_order_id === exchangeId)!;
      assert.ok(order);
      const quantity = protectedFill!.badFill ? 0.5 : 1;
      return { order: { orderId: exchangeId, clientOrderId: client, symbol: scope.symbol, side: order.side,
        status: "FILLED", executedQuantity: 1, cumulativeQuoteQuantity: order.price, price: order.price },
      trades: [{ id: exchangeId, quantity, quoteQuantity: quantity * order.price, isBuyer: order.side === "BUY",
        filledAt: afterProtection(order.side === "BUY" ? 4_000 : 7_000) }] };
    }, readLiveExecutorOrder: async (_run: unknown, client: string, exchangeId: unknown) => {
      if (options.ratePrepared) { calls.push("exact-prepared-order-read"); assert.equal(client, "owned:next-buy-8"); assert.equal(exchangeId, null); }
      return { order: options.rateObserved ? { status: "FILLED" } : null };
    },
      readLiveExecutorState: async () => {
      calls.push("exchange-state");
      if (options.permissionLateTopology && calls.filter(c => c === "exchange-state").length === 2) {
        const open = slots.find(slot => slot.entry_state === "OPEN")!;
        const empty = slots.find(slot => slot.entry_state === "PLANNED")!;
        Object.assign(open, { entry_state: "PLANNED", position_quantity: 0 });
        Object.assign(empty, { entry_state: "OPEN", position_quantity: 1 });
      }
      return { ...scope, filters: { quantityStep: 0.001 },
        price: { price: 630, observedAt: new Date().toISOString() }, observed_at: new Date().toISOString(),
        balances: options.unknownBnb ? [] : [{ asset: "BNB", free: options.bnbFree ?? .001 }],
        bnb_quote_price: { symbol: "BNBBRL", price: 6000,
          observedAt: new Date(Date.now() - (options.staleBnb ? 30_001 : 0)).toISOString() },
        open_orders: options.missingTp || options.permissionLateFill && calls.filter(c => c === "exchange-state").length > 1
          ? [] : options.caixetaLayout || options.fullOpenPermission || protectedFill
          ? orders.filter(order => protectedFill || options.legacyTradeIncidentAt ? order.status === "NEW" : order.status !== "PREPARED").map(order => ({ id: order.exchange_order_id, side: order.side,
            clientOrderId: order.client_order_id, status: "NEW", price: order.price,
            executedQuantity: 0, originalQuantity: 1 })) : options.permissionRecovery
          ? [{ id: "tp-a", side: "SELL", clientOrderId: "owned:tp", status: "NEW", price: 650, executedQuantity: 0, originalQuantity: 1 },
            { id: "buy-a", side: "BUY", clientOrderId: "owned:buy", status: "NEW", price: options.permissionResidentPrice ?? 630,
              executedQuantity: 0, originalQuantity: options.permissionResidentQuantity ?? 1 }]
          : [{ id: "tp-a", side: "SELL", clientOrderId: "owned:tp" }] };
    }, createLiveExecutorOrder: () => assert.fail("Resume must not send an order"),
    cancelLiveExecutorOrder: () => assert.fail("Resume must not cancel an order") },
    "./robot-v1-live-cycle": { LIVE_ACTIVE_ORDER_STATUSES: new Set(["NEW", "PREPARED", "PARTIALLY_FILLED"]),
      LIVE_TERMINAL_ORDER_STATUSES: new Set(["FILLED", "CANCELED"]), liveEngineOrderPrefix: () => "owned:",
      liveUncoveredQuantity: () => 0, liveExposure: () => ({ BTC: 0, SOL: 10, global: 10 }) },
  };
  const compiled = ts.transpileModule(readFileSync(new URL("./robot-v1-live-server.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", compiled)((name: string) => dependencies[name] ?? {}, exports);
  const resume = exports.resumeLiveRun as (...args: string[]) => Promise<{ status: string; recovery_audit?: string }>;
  return { run: (source = "VERIFIED_READ_RECOVERY") => resume("run-a", "user", "SOL", source), calls, writes,
    orders, slots, recoveryAudits };
}

test("TP filter recovery opens only after fresh complete protection and twice-settled dispatches; never sends orders",async()=>{
  const code="COINOPS_LIVE_TP_FILTER_UNPROTECTABLE";
  const incident={...known,code,details:{root_code:code,stage:"PROTECT_TP"}};
  const safe=fixture({alerts:[[incident]],operatorRecovery:true});
  const success = await safe.run("VERIFIED_TP_FILTER_RECOVERY");
  assert.equal(success.status,"RESUMED");
  assert.equal(success.recovery_audit, "RECORDED");
  assert.deepEqual(safe.recoveryAudits, [{ shardId: "executor-02", accountId: "account-a", engineId: "engine-a", runId: "run-a",
    alertCode: code, alertSeenAt: incident.last_seen_at, action: "VERIFIED_TP_FILTER_RECOVERY" }]);
  assert.ok(safe.writes.some(write => write.table === "robot_v1_live_runs" && write.data.lease_owner === null));
  assert.equal(safe.calls.filter(c=>c==="operator-intent-read").length,2);
  for(const option of [{missingTp:true},{operatorPendingDispatch:true},{operatorLateUnsettledDecision:true},
    {operatorOrderStatus:"PREPARED"},{healthy:false},{configPending:true}]) {
    const h=fixture({alerts:[[incident]],operatorRecovery:true,...option});
    await assert.rejects(h.run("VERIFIED_TP_FILTER_RECOVERY"));
    assert.equal(h.writes.some(w=>w.table==="robot_v1_live_alerts"&&w.data.resolved_at),false,JSON.stringify(option));
  }
  const raced=fixture({alerts:[[incident]],operatorRecovery:true,casLost:true});
  await assert.rejects(raced.run("VERIFIED_TP_FILTER_RECOVERY"),/INCIDENT_CHANGED/);
  assert.equal(raced.writes.some(w=>w.table==="robot_v1_live_events"&&w.data.event_type==="LIVE_RESUMED"),false);
  assert.deepEqual(raced.recoveryAudits, []);
  const auditFailure = fixture({ alerts: [[incident]], operatorRecovery: true, watchdogAuditFailed: true });
  const resumed = await auditFailure.run("VERIFIED_TP_FILTER_RECOVERY");
  assert.equal(resumed.status, "RESUMED");
  assert.equal(resumed.recovery_audit, "AUDIT_FAILED");
  assert.ok(auditFailure.writes.some(write => write.table === "robot_v1_live_runs" && write.data.lease_owner === null));
  const wrong=fixture({alerts:[[known]],operatorRecovery:true});
  await assert.rejects(wrong.run("VERIFIED_TP_FILTER_RECOVERY"),/PROTECTION_RECOVERY_UNPROVEN/);
  const grid=fixture({alerts:[[{...incident,code:"COINOPS_STRATEGY_PRICE_INVARIANT_FAILED",
    details:{root_code:"COINOPS_STRATEGY_PRICE_INVARIANT_FAILED",stage:"RECONCILE_ORDERS"}}]],operatorRecovery:true});
  await assert.rejects(grid.run("VERIFIED_GRID_RECOVERY"),/MONTHLY_GRID_RECOVERY_UNPROVEN/);
});

test("legacy525 recovery proves settled decisions twice, complete protection and exact diagnostics without order writes", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_LEDGER_READ_FAILED", details: {
    root_code: "COINOPS_LIVE_LEDGER_READ_FAILED", stage: "RECONCILE_ORDERS", read_path: "ledger/slots", http_status: 525, read_attempts: 1 } };
  const safe = fixture({ alerts: [[incident]] });
  assert.equal((await safe.run()).status, "RESUMED");
  const clear = safe.writes.find(w => w.table === "robot_v1_live_alerts" && w.data.resolved_at)!;
  for (const key of ["http_status", "provider_code", "read_attempts"])
    assert.equal(clear.filters[`details->>${key}`], incident.details[key as keyof typeof incident.details] ?? null);
  assert.ok(safe.writes.every(w => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(w.table)));
  for (const options of [{ missingTp: true }, { missingSlot: true }, { duplicateSlot: true }, { ledgerDenied: true },
    { operatorPendingDispatch: true }, { operatorUnsettledDecision: true }, { operatorProofDenied: true },
    { operatorLatePendingDispatch: true }, { operatorLateUnsettledDecision: true }, { casLost: true }]) {
    const blocked = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(blocked.run());
    if (!options.casLost) assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
  for (const patch of [{ http_status: 526 }, { provider_code: "42501" }, { read_attempts: 2 }]) {
    const blocked = fixture({ alerts: [[incident], [{ ...incident, details: { ...incident.details, ...patch } }]] });
    await assert.rejects(blocked.run(), /INCIDENT_CHANGED/);
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
});

test("legacy521 recovery preserves a full engine and requires fresh finance, twice-settled decisions and exact CAS", async () => {
  const seen = new Date(Date.now() - 60_000).toISOString();
  const incident = { ...known, first_seen_at: seen, last_seen_at: seen,
    code: "COINOPS_LIVE_LEDGER_READ_FAILED", details: { root_code: "COINOPS_LIVE_LEDGER_READ_FAILED",
      stage: "RECONCILE_ORDERS", read_path: "ledger/run_snapshot", http_status: 521, read_attempts: 1 } };
  const safe = fixture({ alerts: [[incident]], fullOpenPermission: true });
  const before = structuredClone([safe.slots, safe.orders]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual([safe.slots, safe.orders], before);
  assert.equal(safe.calls.filter(call => call === "operator-intent-read").length, 2);
  assert.equal(safe.calls.filter(call => call === "operator-dispatch-read").length, 2);
  const clear = safe.writes.find(w => w.table === "robot_v1_live_alerts" && w.data.resolved_at)!;
  for (const key of ["http_status", "provider_code", "read_attempts", "read_path", "stage"])
    assert.equal(clear.filters[`details->>${key}`], incident.details[key as keyof typeof incident.details] ?? null);
  assert.ok(safe.writes.every(w => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(w.table)));
  for (const condition of [{ missingTp: true }, { missingSlot: true }, { duplicateSlot: true }, { ledgerDenied: true },
    { operatorPendingDispatch: true }, { operatorLatePendingDispatch: true }, { operatorUnsettledDecision: true },
    { operatorLateUnsettledDecision: true }, { operatorProofDenied: true }, { configPending: true }, { healthy: false }]) {
    const blocked = fixture({ alerts: [[incident]], fullOpenPermission: true, ...condition });
    await assert.rejects(blocked.run());
    assert.ok(blocked.writes.every(w => w.data.kill_switch !== false && !w.data.resolved_at));
  }
  for (const patch of [{ http_status: 525 }, { provider_code: "42501" }, { read_attempts: 2 }, { read_path: "ledger/orders" }]) {
    const changed = { ...incident, details: { ...incident.details, ...patch } };
    const raced = fixture({ alerts: [[incident], [changed]], fullOpenPermission: true });
    await assert.rejects(raced.run(), /INCIDENT_CHANGED/);
    assert.ok(raced.writes.every(w => w.data.kill_switch !== false));
  }
  const future = new Date(Date.now() + 60_000).toISOString();
  const stale = fixture({ alerts: [[{ ...incident, first_seen_at: future, last_seen_at: future }]], fullOpenPermission: true });
  await assert.rejects(stale.run(), /LEDGER_ORIGIN_RECOVERY_UNPROVEN/);
});

test("order JSON recovery preserves 25 TPs with no BUY when all slots are occupied", async () => {
  const firstSeen = new Date(Date.now() - 60_000).toISOString();
  for (const [code, root, attempts] of [
    ["COINOPS_LIVE_LEDGER_READ_FAILED", "COINOPS_LIVE_LEDGER_READ_FAILED", 1],
    ["COINOPS_LIVE_LEDGER_READ_STALE", "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", 2],
  ] as const) {
    const incident = { ...known, first_seen_at: firstSeen, last_seen_at: firstSeen, code, details: {
      root_code: root, stage: "LOAD_LEDGER", read_path: "ledger/orders", http_status: 200, read_attempts: attempts,
    } };
    const safe = fixture({ alerts: [[incident]], fullOpenPermission: true });
    assert.equal(safe.slots.filter(slot => slot.entry_state === "OPEN").length, 25);
    assert.equal(safe.orders.filter(order => order.side === "SELL").length, 25);
    assert.equal((await safe.run()).status, "RESUMED");
    assert.equal(safe.calls.filter(call => call === "operator-intent-read").length, 2);
    assert.equal(safe.calls.filter(call => call === "operator-dispatch-read").length, 2);
    assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"]
      .includes(write.table)));
    for (const condition of [{ missingTp: true }, { duplicateSlot: true }, { operatorPendingDispatch: true },
      { operatorLateUnsettledDecision: true }, { configPending: true }]) {
      const blocked = fixture({ alerts: [[incident]], fullOpenPermission: true, ...condition });
      await assert.rejects(blocked.run());
      assert.ok(blocked.writes.every(write => write.data.kill_switch !== false && !write.data.resolved_at));
    }
    const changed = { ...incident, details: { ...incident.details, provider_code: "42501" } };
    const raced = fixture({ alerts: [[incident], [changed]], fullOpenPermission: true });
    await assert.rejects(raced.run(), /INCIDENT_CHANGED/);
    assert.ok(raced.writes.every(write => write.data.kill_switch !== false));
  }
});

test("legacy 200 recovery requires the exact order-read fingerprint and later reconciliation", async () => {
  const code = "COINOPS_LIVE_LEDGER_READ_FAILED";
  const details = { root_code: code, stage: "LOAD_LEDGER", read_path: "ledger/orders", http_status: 200, read_attempts: 1 };
  for (const patch of [{ stage: "ARM_ENTRY" }, { read_path: "ledger/slots" },
    { provider_code: "42501" }, { http_status: 400 }, { read_attempts: 2 }])
    assert.equal(isLedgerOrderJsonReadRecovery(code, { ...details, ...patch }), false);
  const future = new Date(Date.now() + 60_000).toISOString();
  const incident = { ...known, code, details, first_seen_at: future, last_seen_at: future };
  const blocked = fixture({ alerts: [[incident]], fullOpenPermission: true });
  await assert.rejects(blocked.run(), /LEDGER_ORDER_JSON_RECOVERY_UNPROVEN/);
  assert.ok(blocked.writes.every(write => write.data.kill_switch !== false && !write.data.resolved_at));
});

test("verified recovery claims lease, proves fresh health/protection and conditionally resolves only its incident", async () => {
  const scenario = fixture();
  assert.equal((await scenario.run()).status, "RESUMED");
  assert.deepEqual(scenario.calls, ["lease-claimed", "alert-read", "health", "exchange-state", "alert-read"]);
  const clear = scenario.writes.find((write) => write.table === "robot_v1_live_alerts" && write.data.resolved_at);
  assert.equal(clear?.filters.code, known.code);
  assert.equal(clear?.filters.last_seen_at, known.last_seen_at);
  assert.equal(clear?.filters.trading_engine_id, "engine-a");
  assert.equal(clear?.filters.first_seen_at, known.first_seen_at);
  assert.equal(clear?.filters["details->>stage"], null);
  assert.equal(clear?.filters["details->>root_code"], null);
  assert.equal(clear?.filters["details->>read_path"], null);
});

test("legacy exposure ARM_ENTRY recovers seven protected OPENs and one resident NEXT BUY only after complete account proof", async () => {
  const code = "COINOPS_LIVE_EXPOSURE_UNAVAILABLE";
  const incident = { ...known, code, details: { stage: "ARM_ENTRY", root_code: code } };
  const safe = fixture({ alerts: [[incident]], caixetaLayout: true });
  assert.equal((await safe.run()).status, "RESUMED");
  const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  assert.equal(clear.filters.code, code); assert.equal(clear.filters.last_seen_at, incident.last_seen_at);
  assert.equal(clear.filters["details->>stage"], "ARM_ENTRY");
  assert.equal(clear.filters["details->>root_code"], code);
  assert.equal(clear.filters["details->>read_path"], null);
  assert.equal(safe.writes.some(write => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"]
    .includes(write.table)), false);
  for (const options of [{ exposureCap: 5 }, { exposureCountMissing: true }, { missingTp: true },
    { missingSlot: true }, { ledgerDenied: true }, { healthy: false }, { configPending: true }, { bulkStatus: "PENDING" }]) {
    const denied = fixture({ alerts: [[incident]], caixetaLayout: true, ...options });
    await assert.rejects(denied.run());
    assert.equal(denied.writes.some(write => write.data.kill_switch === false), false);
  }
});

test("budget metadata-only recovery preserves seven TPs and NEXT BUY after proving settled decisions and dispatches twice", async () => {
  const legacy = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_FAILED";
  const retry = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_RETRY";
  const incidents = [
    ...["ARM_ENTRY", "ASSERT_NEW_POSITION"].map(stage => ({ ...known, code: legacy,
      details: { stage, root_code: legacy } })),
    { ...known, code: retry, details: { stage: "RESOLVE_ACCOUNT_BUDGET_ALERT", root_code: retry,
      metadata_path: "alert/account_budget/resolve" } },
    { ...known, code: "COINOPS_LIVE_LEDGER_READ_STALE", details: { stage: "RESOLVE_ACCOUNT_BUDGET_ALERT",
      root_code: "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", read_path: "ledger/account_budget_alert" } },
  ];
  for (const incident of incidents) {
    const safe = fixture({ alerts: [[incident]], caixetaLayout: true, budgetMetadataRecovery: true });
    const before = JSON.stringify({ orders: safe.orders, slots: safe.slots });
    assert.equal((await safe.run()).status, "RESUMED");
    assert.equal(safe.calls.filter(call => call === "operator-intent-read").length, 2);
    assert.equal(safe.calls.filter(call => call === "operator-dispatch-read").length, 2);
    assert.equal(safe.calls.filter(call => call === "budget-alert-read").length, 1);
    assert.equal(safe.orders.filter(order => order.side === "SELL").length, 7);
    assert.equal(safe.orders.find(order => order.side === "BUY")?.exchange_order_id, "next-buy-8");
    assert.equal(JSON.stringify({ orders: safe.orders, slots: safe.slots }), before);
    assert.equal(safe.writes.some(write => ["robot_v1_live_orders", "robot_v1_live_slots",
      "robot_v1_live_slot_accounts", "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(write.table)), false);
    const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts"
      && write.filters.alert_key === known.alert_key && write.data.resolved_at)!;
    assert.equal(clear.filters.code, incident.code);
    assert.equal(clear.filters.first_seen_at, incident.first_seen_at);
    assert.equal(clear.filters.last_seen_at, incident.last_seen_at);
    assert.equal(clear.filters["details->>metadata_path"], "metadata_path" in incident.details
      ? incident.details.metadata_path : null);
    assert.ok(safe.writes.filter(write => write.table === "trading_engines")
      .every(write => write.filters.id === "engine-a" && write.filters.exchange_account_id === "account-a"));
  }
});

test("budget metadata recovery refuses pending or late financial work, incomplete protection and any deferred hold", async () => {
  const code = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_FAILED";
  const incident = { ...known, code, details: { stage: "ARM_ENTRY", root_code: code } };
  for (const options of [{ operatorPendingDispatch: true }, { operatorUnsettledDecision: true },
    { operatorLatePendingDispatch: true }, { operatorLateUnsettledDecision: true }, { operatorProofDenied: true },
    { missingTp: true }, { missingSlot: true }, { ledgerDenied: true }, { monthlyFailure: true },
    { exposureCap: 5 }, { configPending: true }, { bulkStatus: "PENDING" }, { healthy: false },
    { budgetAlertDeferred: true }, { operatorOrderStatus: "PREPARED" }, { operatorClientOrderId: "foreign:tp" }]) {
    const denied = fixture({ alerts: [[incident]], caixetaLayout: true, budgetMetadataRecovery: true, ...options });
    await assert.rejects(denied.run());
    assert.equal(denied.writes.some(write => write.data.kill_switch === false), false);
    assert.equal(denied.writes.some(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at), false);
    assert.equal(denied.writes.some(write => write.table === "robot_v1_live_events"
      && write.data.event_type === "LIVE_RESUMED"), false);
  }
});

test("hard metadata write failures and counterfeit retry paths never qualify for automatic recovery", async () => {
  const hard = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_WRITE_FAILED";
  const legacy = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_FAILED";
  const retry = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_RETRY";
  for (const incident of [
    { ...known, code: hard, details: { stage: "RESOLVE_ACCOUNT_BUDGET_ALERT", root_code: hard } },
    { ...known, code: "COINOPS_LIVE_RECONCILE_ORDERS_FAILED", details: { stage: "RECONCILE_ORDERS", root_code: hard } },
    { ...known, code: legacy, details: { stage: "RECONCILE_ORDERS", root_code: legacy } },
    { ...known, code: legacy, details: { stage: "ARM_ENTRY", root_code: "EXECUTOR_BINANCE_RESULT_UNKNOWN" } },
    { ...known, code: retry, details: { stage: "ARM_ENTRY", root_code: retry, metadata_path: "alert/account_budget/resolve" } },
    { ...known, code: retry, details: { stage: "RESOLVE_ACCOUNT_BUDGET_ALERT", root_code: retry, metadata_path: "POST/order" } },
  ]) {
    const denied = fixture({ alerts: [[incident]], caixetaLayout: true, budgetMetadataRecovery: true });
    await assert.rejects(denied.run(), /RECOVERY_INCIDENT_CHANGED/);
    assert.equal(denied.calls.includes("exchange-state"), false);
    assert.equal(denied.writes.some(write => write.data.kill_switch === false), false);
  }
});

test("budget recovery refuses an incident identity change after proof and re-closes its engine on final CAS loss", async () => {
  const code = "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_RETRY";
  const incident = { ...known, code, details: { stage: "RESOLVE_ACCOUNT_BUDGET_ALERT", root_code: code,
    metadata_path: "alert/account_budget/resolve" } };
  const changed = fixture({ alerts: [[incident], [{ ...incident,
    details: { ...incident.details, metadata_path: "POST/order" } }]], caixetaLayout: true,
    budgetMetadataRecovery: true });
  await assert.rejects(changed.run(), /RECOVERY_INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
  const lost = fixture({ alerts: [[incident]], caixetaLayout: true, budgetMetadataRecovery: true, casLost: true });
  await assert.rejects(lost.run(), /RECOVERY_INCIDENT_CHANGED/);
  assert.deepEqual(lost.writes.filter(write => write.table === "trading_engines").map(write => write.data.kill_switch), [false, true]);
  assert.equal(lost.writes.some(write => write.table === "robot_v1_live_events"
    && write.data.event_type === "LIVE_RESUMED"), false);
});

test("typed binding exhaustion resumes only its exact read checkpoint, while hard routing/cap errors never inherit a wrapper", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_EXECUTOR_READ_STALE", details: {
    stage: "RECONCILE_ORDERS", root_code: "COINOPS_EXECUTOR_BINDING_READ_UNAVAILABLE", read_path: "executor_binding/engine" } };
  const safe = fixture({ alerts: [[incident]] });
  assert.equal((await safe.run()).status, "RESUMED");
  const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  assert.equal(clear.filters["details->>read_path"], incident.details.read_path);
  for (const rootCode of ["EXECUTOR_ENGINE_SHARD_DENIED", "COINOPS_EXECUTOR_BINDING_READ_FAILED", "COINOPS_LIVE_HARD_CAP_BREACHED"]) {
    const hard = { ...known, code: "COINOPS_LIVE_RECONCILE_ORDERS_FAILED",
      details: { stage: "RECONCILE_ORDERS", root_code: rootCode, read_path: "executor_binding/engine" } };
    const denied = fixture({ alerts: [[hard]] });
    await assert.rejects(denied.run(), /RECOVERY_INCIDENT_CHANGED/);
    assert.equal(denied.writes.some(write => write.data.kill_switch === false), false);
    assert.equal(denied.calls.includes("exchange-state"), false);
  }
});

test("a newly added read_path after the second incident read loses the absent-field final CAS and recloses only its engine", async () => {
  const scenario = fixture({ alerts: [[known]], readPathAddedAtCas: true });
  await assert.rejects(scenario.run(), /RECOVERY_INCIDENT_CHANGED/);
  const clear = scenario.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  assert.equal(clear.filters["details->>read_path"], null);
  assert.deepEqual(scenario.writes.filter(write => write.table === "trading_engines").map(write => write.data.kill_switch), [false, true]);
  assert.equal(scenario.writes.some(write => write.table === "robot_v1_live_events"
    && write.data.event_type === "LIVE_RESUMED"), false);
});

test("explicit operator resume of sole monitor-stale incident requires current full proof and scoped immutable CAS", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_MONITOR_RECONCILIATION_STALE",
    details: { stage: "MONITOR", root_code: "COINOPS_LIVE_MONITOR_RECONCILIATION_STALE",
      read_path: "registry/trading_engines" } };
  const scenario = fixture({ alerts: [[incident]], operatorRecovery: true });
  assert.equal((await scenario.run("OPERATOR_CONTROL")).status, "RESUMED");
  assert.deepEqual(scenario.calls.filter(call => !call.startsWith("operator-")),
    ["lease-claimed", "alert-read", "health", "exchange-state", "alert-read"]);
  assert.equal(scenario.calls.filter(call => call === "operator-intent-read").length, 2);
  assert.equal(scenario.calls.filter(call => call === "operator-dispatch-read").length, 2);
  const clear = scenario.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  for (const [key, value] of Object.entries({ code: incident.code, first_seen_at: incident.first_seen_at,
    last_seen_at: incident.last_seen_at, trading_engine_id: "engine-a", exchange_account_id: "account-a",
    operator_id: "operator", user_id: "user", tenant_id: "tenant", product_id: "product",
    alert_key: "LIVE_RUN:run-a:CRITICAL", resolved_at: null,
    "details->>stage": incident.details.stage, "details->>root_code": incident.details.root_code,
    "details->>read_path": incident.details.read_path })) assert.equal(clear.filters[key], value, key);
  const resumed = scenario.writes.find(write => write.table === "robot_v1_live_events"
    && write.data.event_type === "LIVE_RESUMED")!;
  assert.equal((resumed.data.details as Record<string, unknown>).source, "OPERATOR_CONTROL");
  assert.equal((resumed.data.details as Record<string, unknown>).recovered_alert_code, incident.code);
  assert.equal(scenario.writes.some(write => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"]
    .includes(write.table)), false);
  assert.ok(scenario.writes.filter(write => write.table === "trading_engines")
    .every(write => write.filters.id === "engine-a" && write.filters.exchange_account_id === "account-a"));
});

test("explicit operator resume rejects new/additional/changed critical before unlocking an engine", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_MONITOR_RECONCILIATION_STALE",
    details: { stage: "MONITOR", root_code: "COINOPS_LIVE_MONITOR_RECONCILIATION_STALE", read_path: "registry/trading_engines" } };
  for (const alerts of [
    [[incident, { ...incident, alert_key: "OTHER_CRITICAL" }]],
    [[incident], [incident, { ...incident, alert_key: "OTHER_CRITICAL" }]],
    [[incident], [{ ...incident, code: "COINOPS_LIVE_TP_FAILED" }]],
    [[incident], [{ ...incident, last_seen_at: "2026-09-27T00:01:00Z" }]],
    [[incident], [{ ...incident, first_seen_at: "2026-09-27T00:00:13Z" }]],
    [[incident], [{ ...incident, details: { ...incident.details, stage: "ARM_ENTRY" } }]],
    [[incident], [{ ...incident, details: { ...incident.details, root_code: "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN" } }]],
    [[incident], [{ ...incident, details: { ...incident.details, read_path: "POST/order" } }]],
  ]) {
    const scenario = fixture({ alerts, operatorRecovery: true });
    await assert.rejects(scenario.run("OPERATOR_CONTROL"), /RECOVERY_INCIDENT_CHANGED/);
    assert.equal(scenario.writes.some(write => write.data.kill_switch === false), false);
    assert.equal(scenario.writes.some(write => write.table === "robot_v1_live_events"
      && write.data.event_type === "LIVE_RESUMED"), false);
  }
  const appeared = fixture({ runStatus: "PAUSED", alerts: [[], [incident]], operatorRecovery: true });
  await assert.rejects(appeared.run("OPERATOR_CONTROL"), /RECOVERY_INCIDENT_CHANGED/);
  assert.equal(appeared.writes.some(write => write.data.kill_switch === false), false);
});

test("explicit operator resume preserves fail-closed protection and re-closes on final incident CAS loss", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_MONITOR_RECONCILIATION_STALE" };
  for (const options of [{ missingTp: true }, { healthy: false }, { missingSlot: true }, { ledgerDenied: true },
    { monthlyFailure: true }, { configPending: true }, { bulkStatus: "PENDING" }, { bulkStatus: "BLOCKED_SAFE" }]) {
    const scenario = fixture({ alerts: [[incident]], operatorRecovery: true, ...options });
    await assert.rejects(scenario.run("OPERATOR_CONTROL"));
    assert.equal(scenario.writes.some(write => write.data.kill_switch === false), false);
  }
  const lost = fixture({ alerts: [[incident]], casLost: true, operatorRecovery: true });
  await assert.rejects(lost.run("OPERATOR_CONTROL"), /RECOVERY_INCIDENT_CHANGED/);
  const gates = lost.writes.filter(write => write.table === "trading_engines");
  assert.deepEqual(gates.map(write => write.data.kill_switch), [false, true]);
  assert.ok(gates.every(write => write.filters.id === "engine-a" && write.filters.exchange_account_id === "account-a"));
  assert.equal(lost.writes.some(write => write.table === "robot_v1_live_events"
    && write.data.event_type === "LIVE_RESUMED"), false);
});

test("explicit operator resume never opens on prepared/unknown orders, pending dispatch or unsettled financial decisions", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_MONITOR_RECONCILIATION_STALE" };
  for (const options of [{ operatorPendingDispatch: true }, { operatorUnsettledDecision: true },
    { operatorLatePendingDispatch: true }, { operatorLateUnsettledDecision: true }, { operatorProofDenied: true },
    { operatorExecutedQuantity: 1 }, { operatorClientOrderId: "another-engine:tp" },
    ...["PREPARED", "UNKNOWN", "FAILED", "SUBMITTING", "PENDING_CANCEL"].map(operatorOrderStatus => ({ operatorOrderStatus }))]) {
    const scenario = fixture({ alerts: [[incident]], operatorRecovery: true, ...options });
    await assert.rejects(scenario.run("OPERATOR_CONTROL"));
    assert.equal(scenario.writes.some(write => write.data.kill_switch === false), false);
    assert.equal(scenario.writes.some(write => write.table === "robot_v1_live_events"
      && write.data.event_type === "LIVE_RESUMED"), false);
    assert.equal(scenario.writes.some(write => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"]
      .includes(write.table)), false);
  }
});

test("missing-order alert recovers only after a late trade-backed fill and current exchange agreement", async () => {
  const missing = { ...known, code: "COINOPS_LIVE_EXCHANGE_ORDER_MISSING" };
  const safe = fixture({ alerts: [[missing]], lateFill: true });
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.writes.some((write) => write.table === "trading_engines"
    && write.data.kill_switch === false), true);
  const unproven = fixture({ alerts: [[missing]], lateFill: false });
  await assert.rejects(unproven.run(), /RECOVERY_FILL_EVIDENCE_MISSING/);
  assert.equal(unproven.writes.some((write) => write.data.kill_switch === false), false);
});

test("legacy ledger incident opens only after complete physical rows, permissions and exchange TP proof", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_LEDGER_INCOMPLETE",
    details: { stage: "RECONCILE_ORDERS", root_code: "COINOPS_LIVE_LEDGER_INCOMPLETE" } };
  const safe = fixture({ alerts: [[incident]] });
  assert.equal((await safe.run()).status, "RESUMED");
  for (const options of [{ missingSlot: true }, { duplicateSlot: true }, { ledgerDenied: true },
    { missingTp: true }, { healthy: false }]) {
    const denied = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(denied.run(), /LEDGER_INCOMPLETE|LEDGER_READ_FAILED|EXCHANGE_ORDER_MISSING|EXECUTOR_NOT_ACTIVE/);
    assert.equal(denied.writes.some(w => w.data.kill_switch === false), false);
  }
  assert.ok(safe.writes.filter(w => w.table === "trading_engines")
    .every(w => w.filters.id === "engine-a" && w.filters.exchange_account_id === "account-a"));
});

test("registry recovery revalidates real permissions and TP before opening only its engine", async () => {
  const incident = { ...known, code: "COINOPS_OPERATOR_REGISTRY_UNAVAILABLE",
    details: { stage: "LOAD_LEDGER", root_code: "COINOPS_OPERATOR_REGISTRY_UNAVAILABLE" } };
  const safe = fixture({ alerts: [[incident]] });
  assert.equal((await safe.run()).status, "RESUMED");
  assert.ok(safe.writes.filter(w => w.table === "trading_engines")
    .every(w => w.filters.id === "engine-a" && w.filters.exchange_account_id === "account-a"));
  for (const options of [{ registryDenied: true }, { healthy: false }, { missingTp: true }]) {
    const denied = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(denied.run(), /SCOPE_DENIED|RESUME_EXECUTOR_NOT_ACTIVE|EXCHANGE_ORDER_MISSING/);
    assert.equal(denied.writes.some(w => w.data.kill_switch === false), false);
  }
});

test("registry GET at later normal stages resumes only after complete unchanged engine-scoped proof", async () => {
  const code = "COINOPS_OPERATOR_REGISTRY_UNAVAILABLE";
  for (const stage of ["RECONCILE_ORDERS", "PROTECT_TP", "ASSERT_NEW_POSITION", "ARM_ENTRY",
    "ATH_TRANSITION", "RESTART_CYCLE", "CONFIG_UPDATE"]) {
    const incident = { ...known, code, details: { stage, root_code: code } };
    const safe = fixture({ alerts: [[incident]] });
    assert.equal((await safe.run()).status, "RESUMED", stage);
    assert.deepEqual(safe.calls, ["lease-claimed", "alert-read", "health", "exchange-state", "alert-read"]);
    assert.ok(safe.writes.filter(write => write.table === "trading_engines")
      .every(write => write.filters.id === "engine-a" && write.filters.exchange_account_id === "account-a"));
    assert.equal(safe.writes.some(write => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"]
      .includes(write.table)), false);
  }
  const incident = { ...known, code, details: { stage: "ARM_ENTRY", root_code: code } };
  for (const options of [{ registryDenied: true }, { healthy: false }, { missingTp: true }, { missingSlot: true },
    { ledgerDenied: true }, { monthlyFailure: true }, { configPending: true },
    ...["PENDING", "APPLYING", "BLOCKED_SAFE"].map(bulkStatus => ({ bulkStatus }))]) {
    const denied = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(denied.run());
    assert.equal(denied.writes.some(write => write.data.kill_switch === false), false);
  }
  const changed = fixture({ alerts: [[incident], [{ ...incident,
    details: { stage: "LOAD_LEDGER", root_code: code } }]] });
  await assert.rejects(changed.run(), /RECOVERY_INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
});

test("legacy monthly outage resumes under lease only after monthly, health, TP and incident CAS proofs", async () => {
  const incident = { ...known, code: "COINOPS_MONTHLY_GAIN_LEDGER_UNAVAILABLE",
    details: { stage: "RECYCLE_SLOTS", root_code: "COINOPS_MONTHLY_GAIN_LEDGER_UNAVAILABLE" } };
  const safe = fixture({ alerts: [[incident]] });
  assert.equal((await safe.run()).status, "RESUMED");
  for (const options of [{ monthlyFailure: true }, { missingTp: true }, { healthy: false },
    { ledgerDenied: true }, { missingSlot: true }]) {
    const denied = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(denied.run(), /MONTHLY_GAIN_LEDGER_MISMATCH|EXCHANGE_ORDER_MISSING|EXECUTOR_NOT_ACTIVE|LEDGER_READ_FAILED|LEDGER_INCOMPLETE/);
    assert.equal(denied.writes.some(w => w.data.kill_switch === false), false);
  }
  assert.ok(safe.writes.filter(w => w.table === "trading_engines")
    .every(w => w.filters.id === "engine-a" && w.filters.exchange_account_id === "account-a"));
});

test("unknown/additional/changed critical incidents never open the BUY gate", async () => {
  for (const alerts of [
    [[{ ...known, code: "COINOPS_LIVE_TP_FAILED" }]],
    [[known, { ...known, alert_key: "OTHER_CRITICAL" }]],
    [[known], [{ ...known, last_seen_at: "2026-09-27T00:01:00.000Z" }]],
  ]) {
    const scenario = fixture({ alerts });
    await assert.rejects(scenario.run(), /RECOVERY_INCIDENT_CHANGED/);
    assert.equal(scenario.writes.some((write) => write.data.kill_switch === false), false);
  }
});

test("legacy checkpoint outage resumes only with no bulk edit, fresh gate, TP and incident proof", async () => {
  const code = "COINOPS_BULK_CHECKPOINT_UNAVAILABLE";
  const incident = { ...known, code, details: { stage: "CONFIG_UPDATE", root_code: code } };
  const safe = fixture({ alerts: [[incident]] });
  assert.equal((await safe.run()).status, "RESUMED");
  assert.ok(safe.writes.filter(w => w.table === "trading_engines")
    .every(w => w.filters.strategy_config_pending === false && w.filters.id === "engine-a"));
  for (const options of [{ configPending: true }, ...["PENDING", "APPLYING", "BLOCKED_SAFE"].map(bulkStatus => ({ bulkStatus })),
    { lateBulk: true }, { bulkDenied: true }, { missingTp: true }, { healthy: false }, { monthlyFailure: true }]) {
    const denied = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(denied.run(), /CONFIG_UPDATE_PENDING|LEDGER_READ_FAILED|EXCHANGE_ORDER_MISSING|EXECUTOR_NOT_ACTIVE|MONTHLY_GAIN_LEDGER_MISMATCH/);
    assert.equal(denied.writes.some(w => w.data.kill_switch === false), false);
  }
});

test("a concurrent config gate CAS loss recloses only its engine/preparation, never emits RESUMED", async () => {
  const scenario = fixture({ configCasLost: true });
  await assert.rejects(scenario.run(), /RESUME_ENGINE_GATE_FAILED/);
  const gates = scenario.writes.filter(w => w.table === "trading_engines");
  assert.deepEqual(gates.map(w => w.data.kill_switch), [false, true]);
  assert.ok(gates.every(w => w.filters.id === "engine-a" && w.filters.exchange_account_id === "account-a"));
  assert.equal(scenario.writes.some(w => w.table === "robot_v1_live_events" && w.data.event_type === "LIVE_RESUMED"), false);
});

test("known monitor code still cannot bypass unhealthy executor or missing exchange TP", async () => {
  for (const options of [{ healthy: false }, { missingTp: true }]) {
    const scenario = fixture(options);
    await assert.rejects(scenario.run(), /RESUME_EXECUTOR_NOT_ACTIVE|EXCHANGE_ORDER_MISSING/);
    assert.equal(scenario.writes.some((write) => write.data.kill_switch === false), false);
  }
});

test("late incident CAS loss re-closes only this engine instead of reporting success", async () => {
  const scenario = fixture({ casLost: true });
  await assert.rejects(scenario.run(), /RECOVERY_INCIDENT_CHANGED/);
  const engineWrites = scenario.writes.filter((write) => write.table === "trading_engines");
  assert.deepEqual(engineWrites.map((write) => write.data.kill_switch), [false, true]);
  assert.equal(scenario.writes.some((write) => write.table === "robot_v1_live_events"
    && write.data.event_type === "LIVE_RESUMED"), false);
  assert.ok(engineWrites.every((write) => write.filters.id === "engine-a"
    && write.filters.exchange_account_id === "account-a"));
});

test("legacy permission GET wrapper resumes only after settled pre-incident order and dispatch proof under lease/CAS", async () => {
  for (const [code, stage] of [["COINOPS_LIVE_ARM_ENTRY_FAILED", "ARM_ENTRY"],
    ["COINOPS_LIVE_CREDIT_SLOTS_FAILED", "CREDIT_SLOTS"],
    ["COINOPS_LIVE_ASSERT_PROTECTION_FAILED", "ASSERT_PROTECTION"]]) {
    const incident = { ...known, code, details: { stage, root_code: "EXECUTOR_PRODUCTION_PERMISSION_DENIED" } };
    const safe = fixture({ alerts: [[incident]], permissionRecovery: true });
    assert.equal((await safe.run()).status, "RESUMED");
    assert.deepEqual(safe.calls, ["lease-claimed", "alert-read", "health", "exchange-state",
      "permission-intent-read", "permission-dispatch-read", "alert-read", "exchange-state",
      "permission-intent-read", "permission-dispatch-read"]);
    assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(write.table)));
    const cleared = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
    assert.equal(cleared.filters.code, code); assert.equal(cleared.filters.last_seen_at, incident.last_seen_at);
    assert.equal(cleared.filters.first_seen_at, incident.first_seen_at);
    assert.equal(cleared.filters["details->>stage"], stage);
    assert.equal(cleared.filters["details->>root_code"], incident.details.root_code);
    assert.equal(cleared.filters.trading_engine_id, "engine-a");
    const event = safe.writes.find(write => write.table === "robot_v1_live_events")!;
    assert.equal((event.data.details as Record<string, unknown>).source, "VERIFIED_READ_RECOVERY");
    assert.equal((event.data.details as Record<string, unknown>).recovered_alert_code, code);
    for (const options of [{ healthy: false }, { missingTp: true }, { missingSlot: true }, { ledgerDenied: true },
      { configPending: true }, { permissionResidentPrice: 631 }, { permissionResidentQuantity: 2 },
      { permissionRecentOrder: true }, { permissionRecentDecision: true }, { permissionUnsettledDecision: true }, { permissionPendingDispatch: true },
      { permissionProofDenied: true }, { permissionSiblingOrder: true },
      ...["PREPARED", "PARTIALLY_FILLED", "UNKNOWN", "SUBMITTING", "FAILED"].map(permissionOrderStatus => ({ permissionOrderStatus }))]) {
      const denied = fixture({ alerts: [[incident]], permissionRecovery: true, ...options });
      await assert.rejects(denied.run());
      assert.equal(denied.writes.some(write => write.data.kill_switch === false), false);
      assert.equal(denied.writes.some(write => write.table === "robot_v1_live_events" && write.data.event_type === "LIVE_RESUMED"), false);
    }
    const changed = fixture({ alerts: [[incident], [{ ...incident, last_seen_at: "2026-09-27T00:01:00Z" }]], permissionRecovery: true });
    await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
    assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
  }
});

test("full engine ASSERT_PROTECTION recovery proves all TPs and settled intents twice without financial writes", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_ASSERT_PROTECTION_FAILED",
    details: { stage: "ASSERT_PROTECTION", root_code: "EXECUTOR_PRODUCTION_PERMISSION_DENIED" } };
  const safe = fixture({ alerts: [[incident]], fullOpenPermission: true });
  const before = structuredClone([safe.orders, safe.slots]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual([safe.orders, safe.slots], before);
  assert.equal(safe.orders.length, 25);
  for (const call of ["exchange-state", "permission-intent-read", "permission-dispatch-read"])
    assert.equal(safe.calls.filter(c => c === call).length, 2);
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts",
    "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(w.table)), false);
  for (const change of [{ missingTp: true }, { missingSlot: true }, { duplicateSlot: true }, { healthy: false },
    { permissionRecentDecision: true }, { permissionUnsettledDecision: true }, { permissionPendingDispatch: true },
    { permissionProofDenied: true }, { permissionLateDecision: true }, { permissionLateDispatch: true },
    { configPending: true }, { bulkStatus: "PENDING" }, { exposureCap: 5 }]) {
    const blocked = fixture({ alerts: [[incident]], fullOpenPermission: true, ...change });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
  const incomplete = fixture({ alerts: [[incident]], fullOpenPermission: true });
  incomplete.slots[24].entry_state = "PLANNED";
  await assert.rejects(incomplete.run(), /PERMISSION_RECOVERY_UNPROVEN/);
  const changed = fixture({ alerts: [[incident], [{ ...incident, details: { ...incident.details, stage: "PROTECT_TP" } }]], fullOpenPermission: true });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(w => w.data.kill_switch === false), false);
});

test("protection-only settlement after permission failure resumes with zero BUY and a physically complete grid", async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const incident = { ...known, first_seen_at: at, last_seen_at: at, code: "COINOPS_LIVE_ASSERT_PROTECTION_FAILED",
    details: { stage: "ASSERT_PROTECTION", root_code: "EXECUTOR_PRODUCTION_PERMISSION_DENIED" } };
  for (const tpStatus of ["NEW", "FILLED"] as const) {
    const safe = fixture({ alerts: [[incident]], protectedFill: { at, tpStatus } });
    assert.equal((await safe.run()).status, "RESUMED");
    assert.equal(safe.calls.filter(call => call === "protection-fill-read").length, tpStatus === "NEW" ? 2 : 4);
    for (const call of ["archive-proof", "permission-intent-read", "permission-dispatch-read"])
      assert.equal(safe.calls.filter(value => value === call).length, 2);
    assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots"].includes(write.table)));
  }
  for (const change of [{ missingArchive: true }, { badFill: true }, { badAck: true }, { staleReconciliation: true },
    { ambiguousArchive: true }, { extraBuy: true }]) {
    const unsafe = fixture({ alerts: [[incident]], protectedFill: { at, ...change } });
    await assert.rejects(unsafe.run(), /PERMISSION_RECOVERY_UNPROVEN/);
    assert.ok(unsafe.writes.every(write => write.data.kill_switch !== false && !write.data.resolved_at));
  }
  for (const change of [{ permissionLateDecision: true }, { permissionLateDispatch: true }, { missingTp: true },
    { duplicateSlot: true }, { healthy: false }]) {
    const unsafe = fixture({ alerts: [[incident]], protectedFill: { at }, ...change });
    await assert.rejects(unsafe.run());
    assert.ok(unsafe.writes.every(write => write.data.kill_switch !== false && !write.data.resolved_at));
  }
});

test("legacy permission recovery tolerates bounded DB/caller skew without rounding incident CAS timestamps", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_ARM_ENTRY_FAILED",
    details: { stage: "ARM_ENTRY", root_code: "EXECUTOR_PRODUCTION_PERMISSION_DENIED" },
    first_seen_at: "2026-10-11 15:07:18.029158+00", last_seen_at: "2026-10-11 15:07:18.019+00" };
  const safe = fixture({ alerts: [[incident]], permissionRecovery: true,
    permissionExpectedCutoff: "2026-10-11T15:05:48.019Z" });
  assert.equal((await safe.run()).status, "RESUMED");
  const cleared = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  assert.equal(cleared.filters.first_seen_at, incident.first_seen_at);
  assert.equal(cleared.filters.last_seen_at, incident.last_seen_at);
  assert.equal(cleared.filters["details->>stage"], incident.details.stage);
  assert.equal(cleared.filters["details->>root_code"], incident.details.root_code);
});

test("fee observation outage cannot resume on TP proof alone; fresh known BNB resumes through the existing scoped lease/CAS", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_EXECUTOR_READ_STALE", details: {
    root_code: "COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE", stage: "OBSERVE_BNB_FEE", read_path: "snapshot/bnb_fee" } };
  for (const options of [{ staleBnb: true }, { unknownBnb: true }]) {
    const blocked = fixture({ alerts: [[incident]], ...options });
    await assert.rejects(blocked.run(), /BNB_FEE_BALANCE_UNAVAILABLE/);
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false);
    assert.equal(blocked.writes.some(write => write.data.resolved_at), false);
    assert.ok(blocked.calls.includes("lease-claimed"));
  }
  for (const bnbFree of [0, .00001, .001]) {
    const safe = fixture({ alerts: [[incident]], bnbFree });
    assert.equal((await safe.run()).status, "RESUMED", "known shortage safely resumes to the normal BUY-only HOLD");
    const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
    assert.equal(clear.filters.trading_engine_id, "engine-a");
    assert.equal(clear.filters.exchange_account_id, "account-a");
    assert.equal(clear.filters.first_seen_at, incident.first_seen_at);
    assert.equal(clear.filters.last_seen_at, incident.last_seen_at);
    assert.equal(clear.filters["details->>root_code"], incident.details.root_code);
    assert.equal(clear.filters["details->>read_path"], incident.details.read_path);
    assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(write.table)));
  }
  for (const changed of [{ ...incident, details: { ...incident.details, root_code: "EXECUTOR_ORDER_QUERY_FAILED" } },
    { ...incident, details: { ...incident.details, read_path: "/v1/state" } }]) {
    const blocked = fixture({ alerts: [[incident], [changed]] });
    await assert.rejects(blocked.run(), /INCIDENT_CHANGED/);
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false);
  }
});

test("capital audit recovery rereads the GET and proves settled decisions twice without replaying confirmation or orders", async () => {
  const legacy = "COINOPS_LIVE_CAPITAL_AUDIT_UNAVAILABLE";
  const cases = [
    ...["ARM_ENTRY", "ASSERT_NEW_POSITION"].map(stage => ({ ...known, code: legacy,
      details: { stage, root_code: legacy } })),
    { ...known, code: "COINOPS_LIVE_LEDGER_READ_STALE", details: { stage: "CONFIRM_CAPITAL_REFRESH",
      root_code: "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", read_path: "ledger/capital_refresh_events" } },
  ];
  for (const incident of cases) {
    // A pending audit plan can be a legitimate fill/cancel race. It is not
    // permission to write CONFIRMED and cannot replace financial truth proof.
    const safe = fixture({ alerts: [[incident]], capitalAuditRecovery: true,
      caixetaLayout: true, capitalAuditPendingPlan: true });
    const ordersBefore = structuredClone(safe.orders);
    assert.equal((await safe.run()).status, "RESUMED");
    assert.deepEqual(safe.calls, ["lease-claimed", "alert-read", "health", "exchange-state",
      "operator-intent-read", "operator-dispatch-read", "capital-audit-read", "alert-read",
      "operator-intent-read", "operator-dispatch-read"]);
    const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
    assert.equal(clear.filters.code, incident.code);
    assert.equal(clear.filters["details->>stage"], incident.details.stage);
    assert.equal(clear.filters["details->>root_code"], incident.details.root_code);
    assert.ok(safe.writes.filter(write => write.table === "robot_v1_live_events")
      .every(write => write.data.event_type === "LIVE_RESUMED"));
    assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(write.table)));
    assert.deepEqual(safe.orders, ordersBefore);
    for (const options of [{ capitalAuditReadDenied: true }, { capitalAuditIncomplete: true },
      { operatorUnsettledDecision: true }, { operatorPendingDispatch: true },
      { operatorLateUnsettledDecision: true }, { operatorLatePendingDispatch: true },
      { healthy: false }, { missingTp: true }, { configPending: true }, { ledgerDenied: true }]) {
      const blocked = fixture({ alerts: [[incident]], capitalAuditRecovery: true, caixetaLayout: true, ...options });
      await assert.rejects(blocked.run());
      assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false);
      assert.equal(blocked.writes.some(write => write.data.resolved_at), false);
    }
    const changed = fixture({ alerts: [[incident], [{ ...incident,
      details: { ...incident.details, stage: "POST_ORDER" } }]], capitalAuditRecovery: true, caixetaLayout: true });
    await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
    assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
  }
});

test("final audit legacy recovery proves a new current scoped checkpoint and settled finance twice before exact CAS", async () => {
  const code = "COINOPS_LIVE_EVENT_PERSIST_FAILED";
  const incident = { ...known, code, first_seen_at: new Date(Date.now() - 60_000).toISOString(),
    last_seen_at: new Date(Date.now() - 60_000).toISOString(), details: { stage: "AUDIT_EVENT", root_code: code } };
  const safe = fixture({ alerts: [[incident]], auditEventRecovery: true, caixetaLayout: true });
  const ordersBefore = structuredClone(safe.orders), slotsBefore = structuredClone(safe.slots);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual(safe.calls, ["lease-claimed", "alert-read", "health",
    "operator-intent-read", "operator-dispatch-read", "audit-checkpoint-read", "exchange-state",
    "audit-checkpoint-read", "alert-read", "operator-intent-read", "operator-dispatch-read"]);
  const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  assert.equal(clear.filters.code, code);
  assert.equal(clear.filters.first_seen_at, incident.first_seen_at);
  assert.equal(clear.filters.last_seen_at, incident.last_seen_at);
  for (const key of READ_RECOVERY_DIAGNOSTIC_KEYS)
    assert.equal(clear.filters[`details->>${key}`], incident.details[key as keyof typeof incident.details] ?? null);
  assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(write.table)));
  assert.ok(safe.writes.filter(write => write.table === "robot_v1_live_events")
    .every(write => write.data.event_type === "LIVE_RESUMED"), "never manufacture the missing historical minute");
  assert.deepEqual(safe.orders, ordersBefore); assert.deepEqual(safe.slots, slotsBefore);
  assert.ok(safe.writes.filter(write => write.table === "trading_engines")
    .every(write => write.filters.id === "engine-a" && write.filters.exchange_account_id === "account-a"));
});

test("audit recovery with delayed DB ingestion keeps financial proofs and exact timestamp CAS", async () => {
  const code = "COINOPS_LIVE_EVENT_PERSIST_FAILED";
  const first = Date.now() - 60_000;
  const incident = { ...known, code, first_seen_at: new Date(first).toISOString(),
    last_seen_at: new Date(first - 2646).toISOString(), details: { stage: "AUDIT_EVENT", root_code: code,
      audit_phase: "READBACK", audit_reason: "READBACK_UNAVAILABLE", audit_event_type: "RECONCILED",
      audit_event_key: "RECONCILED:2026-10-31T11:35", audit_attempts: 1, audit_http_status: null, audit_provider_code: null } };
  const safe = fixture({ alerts: [[incident]], auditEventRecovery: true, caixetaLayout: true });
  const orders = structuredClone(safe.orders);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual(safe.orders, orders);
  assert.equal(safe.calls.filter(c => c === "audit-checkpoint-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "operator-dispatch-read").length, 2);
  const clear = safe.writes.find(w => w.table === "robot_v1_live_alerts" && w.data.resolved_at)!;
  assert.equal(clear.filters.first_seen_at, incident.first_seen_at);
  assert.equal(clear.filters.last_seen_at, incident.last_seen_at);
  for (const extra of [{ missingTp: true }, { operatorPendingDispatch: true }]) {
    const blocked = fixture({ alerts: [[incident]], auditEventRecovery: true, caixetaLayout: true, ...extra });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
  const changed = fixture({ alerts: [[incident], [{ ...incident, first_seen_at: new Date(first + 1).toISOString() }]],
    auditEventRecovery: true, caixetaLayout: true });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(w => w.data.kill_switch === false), false);
});

for (const code of ["COINOPS_LIVE_LEASE_LOST", "COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST"])
test(code + " resumes only an original run with two fresh reconciled and settled proofs", async () => {
  const when = new Date(Date.now() - 60_000).toISOString();
  const incident = { ...known, code, first_seen_at: when, last_seen_at: when,
    details: { stage: "AUDIT_EVENT", root_code: code } };
  const options = { alerts: [[incident]], auditEventRecovery: true, caixetaLayout: true };
  const safe = fixture(options), snapshot = structuredClone([safe.orders, safe.slots]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual([safe.orders, safe.slots], snapshot);
  assert.equal(safe.calls.filter(c => c === "audit-checkpoint-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "operator-dispatch-read").length, 2);
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts",
    "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(w.table)), false);
  for (const change of [{ leaseAuditSuccessor: true }, { auditProofMissing: true }, { auditProofDenied: true },
    { auditEventChanges: { observed_at: new Date(Date.now() - 151_000).toISOString() } },
    { auditEventChanges: { observed_at: new Date(Date.now() + 60_000).toISOString() } },
    { auditEventChanges: { run_id: "other" } },
    { auditEventLateChanges: { trading_engine_id: "other" } }, { operatorPendingDispatch: true },
    { operatorLatePendingDispatch: true }, { operatorLateUnsettledDecision: true }, { missingTp: true },
    { missingSlot: true }, { healthy: false }, { configPending: true }, { exposureCap: 5 }]) {
    const blocked = fixture({ ...options, ...change });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false);
  }
  const changed = fixture({ ...options, alerts: [[incident], [{ ...incident, details: { ...incident.details, stage: "POST_ORDER" } }]] });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(w => w.data.kill_switch === false), false);
});

for (const code of ["COINOPS_LIVE_LEASE_LOST", "COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST"])
test(code + " successor requires identical old milestone and settled reset lineage twice", async () => {
  const when = new Date(Date.now() - 60_000).toISOString();
  const incident = { ...known, code, first_seen_at: when, last_seen_at: when,
    details: { stage: "AUDIT_EVENT", root_code: code } };
  const options = { alerts: [[incident]], auditEventRecovery: true, authorityAuditSuccessor: true, caixetaLayout: true };
  const safe = fixture(options), financial = structuredClone([safe.orders, safe.slots]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual([safe.orders, safe.slots], financial);
  assert.equal(safe.calls.filter(c => c === "reset-milestone-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "authority-reset-intent-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "authority-child-read").length, 2);
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_strategy_decisions"].includes(w.table)), false);
  for (const change of [{ resetMilestoneMissing: true }, { resetMilestoneDenied: true },
    { resetMilestoneChanges: { observed_at: new Date(Date.now() - 10_000).toISOString() } },
    { resetMilestoneChanges: { trading_engine_id: "foreign" } },
    { resetMilestoneLateChanges: { observed_at: new Date(Date.now() - 86_398_000).toISOString() } },
    { predecessorChanges: { status: "ACTIVE" } }, { secondSuccessor: true }, { lineageDenied: true },
    { lineageLateChanges: true }, { authorityResetPending: true }, { authorityResetLatePending: true },
    { authorityResetDenied: true }, { authorityChildSuccessor: true }, { milestoneLeaseLost: true },
    { operatorPendingDispatch: true }, { operatorLateUnsettledDecision: true }, { missingTp: true }]) {
    const blocked = fixture({ ...options, ...change }); await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false, JSON.stringify(change));
  }
});

test("audit recovery never opens entries on stale/foreign/missing proof, hard reads, unsettled finance or changed incident", async () => {
  const code = "COINOPS_LIVE_EVENT_PERSIST_FAILED";
  const incident = { ...known, code, first_seen_at: new Date(Date.now() - 60_000).toISOString(),
    last_seen_at: new Date(Date.now() - 60_000).toISOString(), details: { stage: "AUDIT_EVENT", root_code: code } };
  for (const options of [{ auditProofMissing: true }, { auditProofDenied: true },
    { auditEventChanges: { trading_engine_id: "engine-b" } }, { auditEventChanges: { run_id: "run-b" } },
    { auditEventChanges: { event_type: "GAIN_CREDITED" } },
    { auditEventChanges: { observed_at: new Date(Date.now() - 151_000).toISOString() } },
    { auditEventChanges: { observed_at: new Date(Date.now() + 60_000).toISOString() } },
    { auditEventChanges: { event_key: "RECONCILED:2026-10-21T13:28" } },
    { auditEventLateChanges: { trading_engine_id: "engine-b" } },
    { operatorUnsettledDecision: true }, { operatorPendingDispatch: true },
    { operatorLateUnsettledDecision: true }, { operatorLatePendingDispatch: true },
    { healthy: false }, { missingTp: true }, { configPending: true }, { lateBulk: true },
    { monthlyFailure: true }, { missingSlot: true }, { ledgerDenied: true }, { exposureCap: 5 }]) {
    const blocked = fixture({ alerts: [[incident]], auditEventRecovery: true, caixetaLayout: true, ...options });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false, JSON.stringify(options));
    assert.equal(blocked.writes.some(write => write.data.resolved_at), false, JSON.stringify(options));
  }
  const changed = fixture({ alerts: [[incident], [{ ...incident, details: { ...incident.details,
    stage: "POST_ORDER" } }]], auditEventRecovery: true, caixetaLayout: true });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
});

test("typed final audit recovery preserves its immutable diagnostic CAS and does not classify hard audit errors as recoverable", async () => {
  const code = "COINOPS_LIVE_EVENT_PERSIST_FAILED";
  const incident = { ...known, code, first_seen_at: new Date(Date.now() - 60_000).toISOString(),
    last_seen_at: new Date(Date.now() - 60_000).toISOString(), details: { stage: "AUDIT_EVENT", root_code: code,
      audit_phase: "WRITE", audit_reason: "TRANSIENT_EXHAUSTED", audit_event_type: "RECONCILED",
      audit_event_key: "RECONCILED:2026-10-21T13:28", audit_attempts: 2, audit_http_status: 503, audit_provider_code: null } };
  const safe = fixture({ alerts: [[incident]], auditEventRecovery: true });
  assert.equal((await safe.run()).status, "RESUMED");
  const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  for (const key of READ_RECOVERY_DIAGNOSTIC_KEYS)
    assert.equal(clear.filters[`details->>${key}`], incident.details[key as keyof typeof incident.details] ?? null);
  for (const detailChanges of [{ stage: "ARM_ENTRY" }, { stage: "CREDIT_SLOTS" }, { stage: "POST_ORDER" },
    { audit_reason: "HARD_PROVIDER" }, { audit_reason: "READBACK_MISMATCH" },
    { audit_reason: "UNKNOWN" }, { audit_event_type: "GAIN_CREDITED" }, { audit_http_status: 403 },
    { audit_provider_code: "42501" }]) {
    const blocked = fixture({ alerts: [[{ ...incident, details: { ...incident.details, ...detailChanges } }]], auditEventRecovery: true });
    await assert.rejects(blocked.run(), /INCIDENT_CHANGED/);
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false);
  }
  const changed = fixture({ alerts: [[incident], [{ ...incident, details: { ...incident.details,
    audit_event_key: "RECONCILED:2026-10-21T13:29" } }]], auditEventRecovery: true });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
});

const resetReplayIncident = (): ReadRecoveryAlert => ({ ...known, code: "COINOPS_LIVE_EVENT_PERSIST_FAILED",
  first_seen_at: new Date(Date.now() - 60_000).toISOString(), last_seen_at: new Date(Date.now() - 60_000).toISOString(),
  details: { stage: "AUDIT_EVENT", root_code: "COINOPS_LIVE_EVENT_PERSIST_FAILED", audit_phase: "READBACK",
    audit_reason: "READBACK_MISMATCH", audit_event_type: "RESET_RECOVERED", audit_attempts: 1,
    audit_http_status: null, audit_provider_code: null,
    audit_event_key: "RESET_RECOVERED:64b267d0-3897-4783-a07e-69c427472f81" } });

test("old reset milestone count remains immutable while current protected positions recover under twice-proved lineage and CAS", async () => {
  const incident = resetReplayIncident();
  const safe = fixture({ alerts: [[incident]], auditEventRecovery: true, resetReplayRecovery: true, caixetaLayout: true });
  const beforeOrders = structuredClone(safe.orders), beforeSlots = structuredClone(safe.slots);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.calls.filter(value => value === "reset-milestone-read").length, 2);
  assert.equal(safe.calls.filter(value => value === "predecessor-proof-read").length, 2);
  assert.equal(safe.calls.filter(value => value === "successor-proof-read").length, 2);
  assert.equal(safe.calls.filter(value => value === "audit-checkpoint-read").length, 2);
  assert.equal(safe.calls.filter(value => value === "operator-intent-read").length, 2);
  assert.equal(safe.calls.filter(value => value === "operator-dispatch-read").length, 2);
  assert.ok(safe.writes.every(write => !["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts"].includes(write.table)));
  assert.ok(safe.writes.filter(write => write.table === "robot_v1_live_events").every(write => write.data.event_type === "LIVE_RESUMED"));
  const clear = safe.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.resolved_at)!;
  for (const key of READ_RECOVERY_DIAGNOSTIC_KEYS)
    assert.equal(clear.filters[`details->>${key}`], incident.details?.[key] ?? null);
  assert.deepEqual(safe.orders, beforeOrders); assert.deepEqual(safe.slots, beforeSlots);
});

test("reset replay recovery rejects false history, foreign scope, broken lineage, unsettled finance and lease loss", async () => {
  const incident = resetReplayIncident();
  for (const options of [{ resetMilestoneMissing: true }, { resetMilestoneDenied: true },
    { resetMilestoneChanges: { trading_engine_id: "engine-b" } },
    { resetMilestoneChanges: { event_type: "RECONCILED" } },
    { resetMilestoneChanges: { details: { previous_run_id: "other", open_positions: 1, resident_buy_count: 1 } } },
    { resetMilestoneChanges: { details: { previous_run_id: "64b267d0-3897-4783-a07e-69c427472f81", open_positions: 1, resident_buy_count: 1, added: true } } },
    { resetMilestoneChanges: { observed_at: new Date(Date.now() + 60_000).toISOString() } },
    { resetMilestoneChanges: { observed_at: incident.first_seen_at } },
    { resetMilestoneLateChanges: { event_key: "RESET_RECOVERED:00000000-0000-4000-8000-000000000001" } },
    { predecessorChanges: { status: "ACTIVE" } }, { predecessorChanges: { trading_engine_id: "engine-b" } },
    { predecessorChanges: { completed_at: new Date(Date.now()).toISOString() } },
    { successorChanges: { reset_idempotency_key: "different-key" } }, { successorChanges: { id: "other-run" } },
    { secondSuccessor: true }, { lineageDenied: true }, { lineageLateChanges: true },
    { operatorUnsettledDecision: true }, { operatorPendingDispatch: true },
    { operatorLateUnsettledDecision: true }, { operatorLatePendingDispatch: true },
    { milestoneLeaseLost: true }, { auditProofMissing: true }, { missingTp: true }, { configPending: true }]) {
    const blocked = fixture({ alerts: [[incident]], auditEventRecovery: true, resetReplayRecovery: true, caixetaLayout: true, ...options });
    await assert.rejects(blocked.run(), error => { assert.ok(error instanceof Error, JSON.stringify(options)); return true; });
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false, JSON.stringify(options));
    assert.equal(blocked.writes.some(write => write.data.resolved_at), false, JSON.stringify(options));
  }
});

test("reset replay recovery binds previous run and changing incident diagnostics before opening only this engine", async () => {
  const incident = resetReplayIncident();
  for (const changed of [{ ...incident, details: { ...incident.details,
    audit_event_key: "RESET_RECOVERED:00000000-0000-4000-8000-000000000001" } },
    { ...incident, details: { ...incident.details, audit_event_type: "RECONCILED" } }]) {
    const blocked = fixture({ alerts: [[changed]], auditEventRecovery: true, resetReplayRecovery: true, caixetaLayout: true });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false);
  }
  const changed = fixture({ alerts: [[incident], [{ ...incident, last_seen_at: new Date().toISOString() }]],
    auditEventRecovery: true, resetReplayRecovery: true, caixetaLayout: true });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(write => write.data.kill_switch === false), false);
});

test("a future milestone GET outage retains full reset lineage and financial recovery guards", async () => {
  const incident = { ...resetReplayIncident(), code: "COINOPS_LIVE_LEDGER_READ_STALE", details: {
    stage: "AUDIT_EVENT", root_code: "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", read_path: "ledger/reset_recovery_milestone" } };
  const safe = fixture({ alerts: [[incident]], auditEventRecovery: true, resetReplayRecovery: true, caixetaLayout: true });
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.calls.filter(value => value === "reset-milestone-read").length, 2);
  const absent = fixture({ alerts: [[incident]], auditEventRecovery: true, resetReplayRecovery: true,
    resetMilestoneMissing: true, caixetaLayout: true });
  assert.equal((await absent.run()).status, "RESUMED", "confirmed empty GET is not a mismatch or authorization to manufacture history");
  assert.ok(absent.writes.filter(write => write.table === "robot_v1_live_events").every(write => write.data.event_type === "LIVE_RESUMED"));
  for (const options of [{ secondSuccessor: true }, { operatorPendingDispatch: true },
    { operatorLateUnsettledDecision: true }, { missingTp: true }]) {
    const blocked = fixture({ alerts: [[incident]], auditEventRecovery: true, resetReplayRecovery: true, caixetaLayout: true, ...options });
    await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(write => write.data.kill_switch === false), false);
  }
});

test("lineage observation enforces its real deadline even if the provider ignores AbortSignal", async () => {
  const scenario = fixture({ alerts: [[resetReplayIncident()]], auditEventRecovery: true,
    resetReplayRecovery: true, caixetaLayout: true, lineageNeverSettles: true });
  const started = performance.now();
  const keepAlive = setInterval(() => {}, 1_000);
  try { await assert.rejects(scenario.run(), /COINOPS_LIVE_LEDGER_READ_UNAVAILABLE/); }
  finally { clearInterval(keepAlive); }
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 10_000 && elapsed < 15_000, `bounded two-set read took ${elapsed}ms`);
  assert.equal(scenario.calls.filter(value => value === "predecessor-proof-read").length, 2);
  assert.equal(scenario.calls.filter(value => value === "successor-proof-read").length, 2);
  assert.equal(scenario.writes.some(write => write.data.kill_switch === false), false);
  assert.equal(scenario.writes.some(write => write.data.resolved_at), false);
});

test("monthly JSONB replay recovers through canonical finance/lease/CAS twice, without any order write", async () => {
  const incident: ReadRecoveryAlert = { ...known, code: "COINOPS_LIVE_EVENT_PERSIST_FAILED",
    first_seen_at: new Date(Date.now() - 60_000).toISOString(), last_seen_at: new Date(Date.now() - 60_000).toISOString(),
    details: { stage: "ATH_TRANSITION", root_code: "COINOPS_LIVE_EVENT_PERSIST_FAILED", audit_phase: "READBACK",
      audit_reason: "READBACK_MISMATCH", audit_event_type: "MONTHLY_PRIORITY_REFRESHED", audit_attempts: 1,
      audit_http_status: null, audit_provider_code: null } };
  const base = { alerts: [[incident]], auditEventRecovery: true, monthlyAuditRecovery: true, caixetaLayout: true };
  const safe = fixture(base);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.equal(safe.calls.filter(c => c === "monthly-priority-audit-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "audit-checkpoint-read").length, 2);
  assert.equal(safe.calls.filter(c => c === "operator-dispatch-read").length, 2);
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_slot_accounts"].includes(w.table)), false);
  assert.equal(safe.writes.some(w => w.data.event_type === "MONTHLY_PRIORITY_REFRESHED"), false);
  for (const change of [{ monthlyEventMissing: true }, { monthlyEventDenied: true },
    { monthlyEventChanges: { trading_engine_id: "sibling-other-shard" } },
    { monthlyEventLateChanges: { event_key: "foreign-key" } }, { missingTp: true },
    { auditProofMissing: true }, { operatorPendingDispatch: true }, { operatorLateUnsettledDecision: true },
    { monthlyFailure: true }, { healthy: false }, { configPending: true }]) {
    const blocked = fixture({ ...base, ...change }); await assert.rejects(blocked.run());
    assert.equal(blocked.writes.some(w => w.data.kill_switch === false), false, JSON.stringify(change));
    assert.equal(blocked.writes.some(w => w.data.resolved_at), false);
  }
  const changed = fixture({ ...base, alerts: [[incident], [{ ...incident, details: { ...incident.details, audit_attempts: 2 } }]] });
  await assert.rejects(changed.run(), /INCIDENT_CHANGED/);
  assert.equal(changed.writes.some(w => w.data.kill_switch === false), false);
  const lost = fixture({ ...base, casLost: true }); await assert.rejects(lost.run(), /INCIDENT_CHANGED/);
  assert.ok(lost.writes.some(w => w.data.kill_switch === true));
  assert.equal(lost.writes.some(w => w.data.event_type === "LIVE_RESUMED"), false);
});


test("pre-entry permission recovery with 24 TPs and one empty slot proves safety twice without trading", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_ARM_ENTRY_FAILED",
    details: { stage: "ARM_ENTRY", root_code: "EXECUTOR_PRODUCTION_PERMISSION_DENIED" } };
  const scenario = (changes = {}) => {
    const f = fixture({ alerts: [[incident]], fullOpenPermission: true, ...changes });
    if (f.slots[24]) {
      f.slots[24].entry_state = "PLANNED";
      f.slots[24].position_quantity = 0;
    }
    f.orders.pop();
    return f;
  };
  const safe = scenario(), before = structuredClone([safe.orders, safe.slots]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual([safe.orders, safe.slots], before);
  for (const call of ["exchange-state", "permission-intent-read", "permission-dispatch-read"])
    assert.equal(safe.calls.filter(c => c === call).length, 2);
  const event = safe.writes.find(w => w.data.event_type === "LIVE_RESUMED");
  assert.equal((event?.data.details as Record<string, unknown>).recovery_proof, "PERMISSION_PRE_ENTRY_SETTLED_TWICE");
  assert.ok(safe.writes.filter(w => w.table === "trading_engines").every(w => w.filters.id === "engine-a"));
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts",
    "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(w.table)), false);
  for (const change of [{ missingTp: true }, { missingSlot: true }, { duplicateSlot: true }, { healthy: false },
    { permissionRecentDecision: true }, { permissionUnsettledDecision: true }, { permissionPendingDispatch: true },
    { permissionProofDenied: true }, { permissionLateDecision: true }, { permissionLateDispatch: true },
    { permissionLateFill: true },
    { configPending: true }, { bulkStatus: "PENDING" }, { exposureCap: 5 }, { runStatus: "PAUSED" },
    { alerts: [[incident], [{ ...incident, last_seen_at: "2026-09-27T00:01:00Z" }]] }]) {
    const blocked = scenario(change);
    await assert.rejects(blocked.run());
    assert.ok(blocked.writes.every(w => w.data.kill_switch !== false && !w.data.resolved_at));
  }
  for (const state of ["MISSED", "ARMED", "OPEN"]) {
    const blocked = scenario(); blocked.slots[24].entry_state = state;
    await assert.rejects(blocked.run());
    assert.ok(blocked.writes.every(w => w.data.kill_switch !== false));
  }
  const missed = scenario(); Object.assign(missed.slots[24], { missed_at: new Date().toISOString() });
  await assert.rejects(missed.run());
  assert.ok(missed.writes.every(w => w.data.kill_switch !== false));
  const residual = scenario(); residual.slots[24].position_quantity = .0001;
  await assert.rejects(residual.run());
  assert.ok(residual.writes.every(w => w.data.kill_switch !== false));
});

test("protection-stage permission recovery with 24 TPs and one empty slot proves safety twice without trading", async () => {
  const incident = { ...known, code: "COINOPS_LIVE_ASSERT_PROTECTION_FAILED",
    details: { stage: "ASSERT_PROTECTION", root_code: "EXECUTOR_PRODUCTION_PERMISSION_DENIED" } };
  const scenario = (changes = {}) => {
    const f = fixture({ alerts: [[incident]], fullOpenPermission: true, ...changes });
    if (f.slots[24]) {
      f.slots[24].entry_state = "PLANNED";
      f.slots[24].position_quantity = 0;
    }
    f.orders.pop();
    return f;
  };
  const safe = scenario(), before = structuredClone([safe.orders, safe.slots]);
  assert.equal((await safe.run()).status, "RESUMED");
  assert.deepEqual([safe.orders, safe.slots], before);
  for (const call of ["exchange-state", "permission-intent-read", "permission-dispatch-read"])
    assert.equal(safe.calls.filter(c => c === call).length, 2);
  const event = safe.writes.find(w => w.data.event_type === "LIVE_RESUMED");
  assert.equal((event?.data.details as Record<string, unknown>).recovery_proof, "PERMISSION_PROTECTED_IDLE_SETTLED_TWICE");
  assert.ok(safe.writes.filter(w => w.table === "trading_engines").every(w => w.filters.id === "engine-a"));
  assert.equal(safe.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts",
    "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(w.table)), false);
  for (const change of [{ missingTp: true }, { missingSlot: true }, { duplicateSlot: true }, { healthy: false },
    { permissionRecentDecision: true }, { permissionUnsettledDecision: true }, { permissionPendingDispatch: true },
    { permissionProofDenied: true }, { permissionLateDecision: true }, { permissionLateDispatch: true },
    { permissionLateFill: true }, { permissionLateTopology: true },
    { configPending: true }, { bulkStatus: "PENDING" }, { exposureCap: 5 }, { runStatus: "PAUSED" },
    { alerts: [[incident], [{ ...incident, last_seen_at: "2026-09-27T00:01:00Z" }]] }]) {
    const blocked = scenario(change);
    await assert.rejects(blocked.run());
    assert.ok(blocked.writes.every(w => w.data.kill_switch !== false && !w.data.resolved_at));
  }
  const cas = scenario({ casLost: true });
  await assert.rejects(cas.run(), /INCIDENT_CHANGED/);
  assert.ok(cas.writes.some(w => w.data.kill_switch === true));
  assert.equal(cas.writes.some(w => w.data.event_type === "LIVE_RESUMED"), false);
  for (const state of ["MISSED", "ARMED", "OPEN"]) {
    const blocked = scenario(); blocked.slots[24].entry_state = state;
    await assert.rejects(blocked.run());
    assert.ok(blocked.writes.every(w => w.data.kill_switch !== false));
  }
  const missed = scenario(); Object.assign(missed.slots[24], { missed_at: new Date().toISOString() });
  await assert.rejects(missed.run());
  assert.ok(missed.writes.every(w => w.data.kill_switch !== false));
  const residual = scenario(); residual.slots[24].position_quantity = .0001;
  await assert.rejects(residual.run());
  assert.ok(residual.writes.every(w => w.data.kill_switch !== false));
});
