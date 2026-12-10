import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import * as monthlyRecovery from "./monthly-read-recovery.ts";
import * as recovery from "./live-read-recovery.ts";
import * as closedCycle from "./closed-cycle-metadata-recovery.ts";
import { cumulativeSlotGoal } from "./cumulative-slot-goal.ts";
import { rankMonthlySlots } from "./monthly-slot-policy.ts";
import { assertRowEngine } from "./operator-context.ts";

const NOW = Date.parse("2026-12-10T22:30:00Z");
type Options = { monthlyDenied?: boolean; lateMonthlyChange?: boolean; pendingDispatchAt?: number;
  cap?: number; partial?: boolean; changedIncident?: boolean; lateScopeChange?: boolean; lostCas?: boolean;
  runChange?: Record<string, unknown>; badBalance?: boolean; missingTp?: boolean; staleState?: boolean;
  lateConfigChange?: boolean; metadataDenied?: boolean; leaseMismatch?: boolean;
  nativeFillAt?: number; nativeQuantityChangeAt?: number; foreignState?: boolean };

function fixture(options: Options = {}) {
  const calls: string[] = [], writes: Array<{ table: string; values: Record<string, unknown> }> = [];
  const scope = { product_id: "162a3e3f-d994-4e74-90db-ae666924c77f", tenant_id: "371dbf6e-2ce4-4bfe-9e15-3a25f2905607",
    user_id: "6ecc0b31-97f1-4cbd-890e-17863cbcd7c6", operator_id: "d508bb3e-5a1d-4579-bd7a-de171c118d25",
    exchange_account_id: "bd53d78d-9dd2-4401-8e03-3fbafe7c1198", trading_engine_id: "93f1b53c-e0c8-4a56-8dce-91a65a41fd71",
    symbol: "BTCUSDT", quote_asset: "USDT" };
  const goal = cumulativeSlotGoal({ policy: "CUMULATIVE_LIFETIME_V1", anchor_at: "2026-10-02T12:00:00Z",
    schedule: [{ effective_period: "2026-10", monthly_target: 7, source: "FIRST_BUY" }] }, new Date(NOW));
  const run = { ...scope, id: "13a9cd2a-efed-4239-9c58-a6673d5b3322", asset: "BTC", status: "ACTIVE", slot_count: 25,
    previous_run_id: null, last_reconciled_at: new Date(NOW - 20_000).toISOString(), last_error: null,
    strategy_version: "V1", lease_owner: "test-owner", config_version: 2, gain_rate: .055,
    entry_regime: "NORMAL", entry_spacing: .02, ath_period_key: "2026-12", ath_transition_key: null,
    anchor_price: 98000, config_snapshot: { slot_goal_state: goal, gain_rate: .055, normal_spacing_rate: .02,
      post_ath_spacing_rate: .02, source_config_version: 2 },
    engine: { ...scope, executor_shard_id: "executor-02", status: "ACTIVE", global_kill_switch: false,
      account_kill_switch: false, engine_kill_switch: true, slot_count: 25 }, ...options.runChange };
  const incident = { alert_key: `LIVE_RUN:${run.id}:CRITICAL`, code: "COINOPS_LIVE_LEDGER_READ_FAILED",
    first_seen_at: "2026-12-10T21:35:37.315458+00:00", last_seen_at: "2026-12-10T21:35:37.234+00:00",
    details: { root_code: "COINOPS_LIVE_LEDGER_READ_FAILED", stage: "ATH_TRANSITION", read_path: "ledger/monthly_gains",
      source: "ENGINE", http_status: 409, read_attempts: 1 } };
  const slots = Array.from({ length: 25 }, (_, i) => ({ ...scope, id: `slot-${i + 1}`, run_id: run.id,
    slot_number: i + 1, entry_state: i === 0 ? "OPEN" : i === 1 ? "ARMED" : "PLANNED", operation_sequence: 1,
    position_quantity: i === 0 ? .001 : 0, position_committed_brl: i === 0 ? 9 : 0,
    target_buy_price: 9000, entry_reference_price: 9000, entry_origin: "GRID", missed_at: null }));
  const accounts = slots.map(s => ({ ...scope, slot_number: s.slot_number, gain_count: s.slot_number === 1 ? 9 : 0,
    contribution_brl: 10, market_pnl_brl: 0, manual_gain_brl: 0, fees_brl: 0, dust_cost_brl: 0,
    balance_brl: options.badBalance && s.slot_number === 1 ? 99 : 10 }));
  const orders = [
    { ...scope, id: "tp", slot_id: "slot-1", operation_sequence: 1, side: "SELL", purpose: "TP", status: "NEW",
      client_order_id: "owned:tp", exchange_order_id: "exchange-tp", price: 10000, requested_quantity: .001,
      executed_quantity: 0, cumulative_quote: 0, trades_reconciled: true, submission_guarded_at: "earlier" },
    { ...scope, id: "buy", slot_id: "slot-2", operation_sequence: 1, side: "BUY", purpose: "ENTRY",
      status: options.partial ? "PARTIALLY_FILLED" : "NEW", client_order_id: "owned:buy", exchange_order_id: "exchange-buy",
      price: 9000, requested_quantity: .001, executed_quantity: 0, cumulative_quote: 0,
      trades_reconciled: true, submission_guarded_at: "earlier" },
  ];
  const statuses = rankMonthlySlots("BTC", new Date(NOW), slots.map((s, i) => ({ physicalSlotNumber: s.slot_number,
    physicalSlotId: `REAL:${scope.trading_engine_id}:${s.slot_number}`, lifetimeGainCount: i === 0 ? 9 : 0,
    monthlyGainCount: i === 0 ? 2 : 0, marketGainCount: i === 0 ? 9 : 0, manualGainCount: 0,
    monthlyMarketGainCount: i === 0 ? 2 : 0, monthlyManualGainCount: 0, balanceUsdc: 10,
    entryState: s.entry_state, entryBlocked: i === 0 })), goal.target, 25, "MONTHLY_GAINS_V1", goal);
  let incidentReads = 0, monthlyReads = 0, dispatchReads = 0, ledgerReads = 0, metadataReads = 0, stateReads = 0;
  const service = { from(table: string) {
    let update: Record<string, unknown> | undefined;
    const filters: Record<string, unknown> = {};
    const q = { select: () => q, eq: (key: string, value: unknown) => { filters[key] = value; return q; },
      is: (key: string, value: unknown) => { filters[key] = value; return q; }, in: () => q, or: () => q,
      limit: () => q, gt: () => q, abortSignal: () => q, single: () => q, maybeSingle: () => q,
      update: (value: Record<string, unknown>) => { update = value; return q; },
      then: (resolve: (r: unknown) => unknown) => {
        if (update) { writes.push({ table, values: update }); return Promise.resolve({ error: null,
          data: table === "robot_v1_live_alerts" ? options.lostCas ? [] : [{ id: "incident" }]
            : { id: table, kill_switch: update.kill_switch } }).then(resolve); }
        if (table === "robot_v1_live_alerts") {
          incidentReads++;
          const row = options.changedIncident && incidentReads > 1 ? { ...incident, last_seen_at: new Date(NOW).toISOString() } : incident;
          return Promise.resolve({ data: [row], error: null }).then(resolve);
        }
        if (table === "robot_v1_live_runs") {
          metadataReads++; calls.push("run-metadata");
          const current = structuredClone(run);
          if (options.lateConfigChange && metadataReads > 1) current.anchor_price = 97000;
          if (options.leaseMismatch) current.lease_owner = "other-owner";
          return Promise.resolve({ data: options.metadataDenied ? null : current,
            error: options.metadataDenied ? { code: "42501" } : null }).then(resolve);
        }
        if (table === "robot_v1_strategy_decisions") { calls.push("decisions"); return Promise.resolve({ data: [], error: null }).then(resolve); }
        if (table === "account_order_budget_reservations") {
          dispatchReads++; calls.push("dispatch");
          return Promise.resolve({ data: options.pendingDispatchAt === dispatchReads ? [{ client_order_id: "pending" }] : [], error: null }).then(resolve);
        }
        assert.fail(`Unexpected DB boundary ${table} ${JSON.stringify(filters)}`);
      } };
    return q;
  } };
  const transport = { readLiveExecutorState: async () => {
    calls.push("state"); stateReads++;
    return { ...scope, exchange_account_id: options.foreignState ? "foreign" : scope.exchange_account_id,
      observed_at: new Date(NOW - (options.staleState ? 31_000 : 100)).toISOString(),
      price: { price: 9800, observedAt: new Date(NOW).toISOString() }, filters: { quantityStep: .00001, priceTick: .01 },
      open_orders: orders.filter(o => !(options.missingTp && o.side === "SELL")).map(o => ({ id: o.exchange_order_id,
        clientOrderId: o.client_order_id, symbol: scope.symbol, side: o.side,
        status: o.side === "BUY" && options.nativeFillAt === stateReads ? "PARTIALLY_FILLED" : o.status, price: o.price,
        originalQuantity: o.requested_quantity * (o.side === "BUY" && options.nativeQuantityChangeAt === stateReads ? 2 : 1),
        executedQuantity: o.side === "BUY" && options.nativeFillAt === stateReads ? .0005 : o.executed_quantity })) };
  }, readLiveExecutorOrder: async () => ({ order: null }),
  createLiveExecutorOrder: () => assert.fail("Recovery cannot create an order"),
  cancelLiveExecutorOrder: () => assert.fail("Recovery cannot cancel an order") };
  const dependencies: Record<string, unknown> = { "node:crypto": crypto, "./monthly-read-recovery": monthlyRecovery,
    "./live-read-recovery": recovery, "./closed-cycle-metadata-recovery": closedCycle,
    "./monthly-priority-audit": { sameMonthlyGoal: isDeepStrictEqual },
    "./strategy-engine": { STRATEGY_VERSION: "V1" },
    "./operator-context": { assertRowEngine },
    "../supabase/service-role": { createServiceRoleClient: () => service },
    "./live-executor-transport": transport,
    "./live-executor-health": { loadLiveEngineExecutorStatus: async () => ({ gate: "LIVE_EXECUTOR_PROTECTED" }) },
    "./robot-v1-live-cycle": { liveEngineOrderPrefix: () => "owned:", liveUncoveredQuantity: () => 0,
      LIVE_ACTIVE_ORDER_STATUSES: new Set(["NEW", "PARTIALLY_FILLED", "PREPARED"]),
      LIVE_TERMINAL_ORDER_STATUSES: new Set(["FILLED", "CANCELED", "REJECTED", "EXPIRED"]) },
    "../coinops-watchdog/watchdog-recovery-audit": { recordVerifiedReadRecovery: async () => "RECORDED" } };
  const source = readFileSync(new URL("./robot-v1-live-server.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022 } }).outputText;
  const exposed: Record<string, unknown> = {};
  const hooks = { assertScope: () => {}, claim: async () => run,
    validateRunEngine: async () => run.engine, renewLease: async () => { calls.push("lease"); },
    assertNoPendingStrategyUpdate: async () => { calls.push("config"); },
    scopedPreparation: async () => ({ live_enabled: true, kill_switch: true, max_total_exposure_brl: 100 }),
    runRows: async () => { ledgerReads++; calls.push("ledger"); const ledger = structuredClone({ slots, orders, accounts });
      if (options.lateScopeChange && ledgerReads > 1) ledger.accounts[0].balance_brl = 100; return ledger; },
    monthly: async () => { monthlyReads++; calls.push("monthly"); if (options.monthlyDenied) throw Error("COINOPS_LIVE_LEDGER_READ_FAILED");
      return structuredClone(statuses).map((s, i) => options.lateMonthlyChange && monthlyReads > 2 && i === 0
        ? { ...s, lifetimeGainCount: 10, marketGainCount: 10, priorityGainCount: 10 } : s); },
    quoteCap: async () => options.cap ?? 100,
    exposure: async () => ({ BTC: 10, global: 10 }),
    assertLiveResidentPrices: () => { calls.push("resident-prices"); },
    event: async (_s: unknown, _r: unknown, _k: unknown, type: string) => { calls.push(`event:${type}`); },
    release: async () => { calls.push("released"); },
    preventNewBuys: async () => { calls.push("reclosed"); } };
  const hookSource = Object.keys(hooks).map(name => `${name}=hooks.${name};`).join("\n");
  new Function("require", "exports", "hooks", compiled + `\n${hookSource}\nexports.resumeImpl=resumeLiveRunImpl;`)(
    (name: string) => dependencies[name] ?? {}, exposed, hooks);
  const resume = exposed.resumeImpl as (...args: string[]) => Promise<{ status: string }>;
  return { run, incident, statuses, orders, slots, accounts, calls, writes,
    resume: () => resume(run.id, scope.user_id, "BTC", "VERIFIED_READ_RECOVERY") };
}

async function withClock(work: () => Promise<void>) {
  const original = Date.now; Date.now = () => NOW;
  try { await work(); } finally { Date.now = original; }
}

test("real resume and private monthly helper require two current proofs before the canonical gate/CAS path", () => withClock(async () => {
  const f = fixture(), before = structuredClone([f.slots, f.accounts, f.orders]);
  assert.equal((await f.resume()).status, "RESUMED");
  assert.ok(f.calls.filter(c => c === "dispatch").length >= 2);
  assert.ok(f.calls.filter(c => c === "monthly").length >= 2);
  assert.ok(f.calls.filter(c => c === "state").length >= 2);
  assert.equal(f.calls.filter(c => c === "run-metadata").length, 2);
  assert.ok(f.writes.some(w => w.table === "robot_v1_live_preparations" && w.values.kill_switch === false));
  assert.ok(f.writes.some(w => w.table === "robot_v1_live_alerts" && w.values.resolved_at));
  assert.ok(f.calls.includes("event:LIVE_RESUMED"));
  assert.deepEqual([f.slots, f.accounts, f.orders], before);
  assert.equal(f.writes.some(w => !["robot_v1_live_preparations", "trading_engines", "robot_v1_live_alerts"].includes(w.table)), false);
}));

test("monthly channel failure, changed proof, dispatch, cap, TP and foreign episode all keep BUY closed", () => withClock(async () => {
  for (const option of [{ monthlyDenied: true }, { lateMonthlyChange: true }, { pendingDispatchAt: 1 },
    { pendingDispatchAt: 2 }, { cap: 5 }, { partial: true }, { changedIncident: true }, { lateScopeChange: true },
    { badBalance: true }, { missingTp: true }, { staleState: true }, { runChange: { exchange_account_id: "foreign" } },
    { lateConfigChange: true }, { metadataDenied: true }, { leaseMismatch: true }, { foreignState: true },
    { nativeFillAt: 1 }, { nativeFillAt: 2 }, { nativeQuantityChangeAt: 1 }, { nativeQuantityChangeAt: 2 }]) {
    const f = fixture(option);
    await assert.rejects(f.resume(), error => error instanceof Error, JSON.stringify(option));
    assert.equal(f.writes.some(w => w.values.kill_switch === false), false, JSON.stringify(option));
    assert.ok(f.calls.includes("released"));
  }
}));

test("lost final incident CAS fails recovery and invokes existing gate compensation", () => withClock(async () => {
  const f = fixture({ lostCas: true });
  await assert.rejects(f.resume(), /INCIDENT_CHANGED/);
  assert.ok(f.calls.includes("reclosed"));
  assert.equal(f.calls.includes("event:LIVE_RESUMED"), false);
}));
