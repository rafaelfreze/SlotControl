import * as capturedMonthly from "./monthly-read-recovery.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as metadata from "./closed-cycle-metadata-recovery.ts";
import * as strategy from "./strategy-engine.ts";
import * as topology from "./engine-slot-topology.ts";
import * as cycle from "./robot-v1-live-cycle.ts";
import { planAthLadder } from "./ath-ladder.ts";
import { ENTRY_PRIORITY_POLICY, monthlyPeriodKey } from "./monthly-slot-policy.ts";

// The VM executes the real private recovery/restart functions. Only persistence,
// lease I/O, profile/monthly reads and exchange observations are fixture ports.
type Row = Record<string, any>;
const compiled = ts.transpileModule(readFileSync(new URL("./robot-v1-live-server.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture() {
  const now = Date.now(), at = (delta: number) => new Date(now + delta).toISOString();
  const scope = { product_id: "product", tenant_id: "tenant", user_id: "user", operator_id: "operator",
    exchange_account_id: "account", trading_engine_id: "engine", quote_asset: "BRL" };
  const run: Row = { ...scope, id: "run", asset: "BTC", symbol: "BTCBRL", status: "ACTIVE", slot_count: 25,
    previous_run_id: null, last_reconciled_at: at(-15_000), lease_owner: "lease", config_snapshot: {},
    strategy_version: strategy.STRATEGY_VERSION,
    engine: { ...scope, base_asset: "BTC", status: "ACTIVE", slot_count: 25, legacy_compatible: false,
      executor_shard_id: "executor-02", engine_kill_switch: false, account_kill_switch: false, global_kill_switch: false } };
  const prefix = cycle.liveEngineOrderPrefix(run.engine as Parameters<typeof cycle.liveEngineOrderPrefix>[0]);
  const slots: Row[] = Array.from({ length: 25 }, (_, i) => ({ ...scope, id: "slot-" + (i + 1), run_id: run.id,
    slot_number: i + 1, operation_sequence: 1, entry_state: i === 0 ? "CLOSED" : "PLANNED", position_quantity: 0,
    target_buy_price: 300_000 - i * 1000, operational_rank: i + 1, post_ath_group: null, entry_origin: "GRID",
    missed_at: null, last_credited_sell_client_order_id: i === 0 ? prefix + "1-S-tp" : null }));
  const accounts: Row[] = slots.map(slot => ({ ...scope, slot_number: slot.slot_number, balance_brl: 15, gain_count: 0 }));
  const baseOrder = { ...scope, run_id: run.id, operation_sequence: 1, requested_quantity: .00004,
    fee_base: 0, trades_reconciled: true, created_at: at(-600_000) };
  const orders: Row[] = [
    { ...baseOrder, id: "initial", slot_id: slots[0].id, slot_number: 1, purpose: "INITIAL", side: "BUY", status: "FILLED",
      client_order_id: prefix + "1-B-initial", exchange_order_id: "101", executed_quantity: .00004, cumulative_quote: 12, price: 300_000 },
    { ...baseOrder, id: "tp", slot_id: slots[0].id, slot_number: 1, purpose: "TP", side: "SELL", status: "FILLED",
      client_order_id: prefix + "1-S-tp", exchange_order_id: "102", executed_quantity: .00004, cumulative_quote: 12.36, price: 309_000 },
    { ...baseOrder, id: "cancel", slot_id: slots[1].id, slot_number: 2, purpose: "ENTRY", side: "BUY", status: "CANCELED",
      client_order_id: prefix + "2-B-cancel", exchange_order_id: "103", executed_quantity: 0, cumulative_quote: 0, price: 294_000 },
  ];
  const ledger = { slots, accounts, orders };
  const state: Row = { ...scope, symbol: "BTCBRL", observed_at: at(0), price: { price: 300_000, observedAt: at(0) },
    filters: { quantityStep: .00001, priceTick: 1, minQuantity: .00001, minNotional: 10 },
    open_orders: [{ clientOrderId: "sibling-engine-TP", side: "SELL", status: "NEW" }] };
  const statuses: Row[] = slots.map(slot => ({ physicalSlotNumber: slot.slot_number, physicalSlotId: slot.id,
    operationalRank: slot.operational_rank, monthlyTargetReached: false, eligibleForNewEntry: true,
    monthlyGainTarget: 2, lifetimeGainCount: 0, monthlyGainCount: 0, priorityGainCount: 0,
    goal: { policy: "CUMULATIVE_LIFETIME_V1" } }));
  const candidates = slots.map(slot => ({ id: slot.id, slotNumber: slot.slot_number, operationSequence: 1,
    buyPrice: slot.target_buy_price, balanceQuote: 15, operationalRank: slot.operational_rank,
    monthlyTargetReached: false, monthlyEntryEligible: true, postAthGroup: null, entryOrigin: "GRID" as const,
    state: slot.entry_state as "CLOSED" | "PLANNED" }));
  const plan = strategy.planStrategyClosedSlot({ asset: "BTC", cycleId: run.id, observedAt: at(0), quoteAsset: "BRL",
    slotCount: 25, entryPriorityPolicy: ENTRY_PRIORITY_POLICY, entryMarketPolicy: strategy.ENTRY_MARKET_POLICY }, candidates, slots[0].id);
  assert.equal(plan.mode, "GLOBAL_RESET");
  const decisions: Row[] = plan.decisions.map(decision => ({ ...scope, ...decision, environment: "REAL", operation_sequence: 1,
    created_at: at(-180_000), dispatched_at: at(-175_000), result: "DISPATCHED", completed_at: null,
    exchange_ack_at: null, error: null }));
  const incident: Row = { ...scope, resolved_at: null, alert_key: "LIVE_RUN:run:CRITICAL", code: "COINOPS_STRATEGY_DECISION_UPDATE_FAILED",
    details: { root_code: "COINOPS_STRATEGY_DECISION_UPDATE_FAILED", stage: "RESTART_CYCLE" },
    first_seen_at: at(-120_000), last_seen_at: at(-120_000) };
  const observed = new Map(orders.map(order => [order.client_order_id, { orderId: order.exchange_order_id,
    clientOrderId: order.client_order_id, symbol: "BTCBRL", side: order.side, status: order.status, price: order.price,
    executedQuantity: order.executed_quantity, cumulativeQuoteQuantity: order.cumulative_quote }]));
  const controls: Row = { successors: [], reservations: [], deniedTable: null, readError: null, leaseLost: false };
  const calls: Row = { reads: [], orders: [], renew: 0, persisted: [], dispatched: [], completed: [], rpc: [] };
  const service = { from(table: string) {
    const eq: Row = {}, includes: Row = {}; let take = Infinity, pending = false;
    const result = (single = false) => {
      calls.reads.push({ table, eq: { ...eq }, includes: { ...includes }, pending, take });
      let rows: Row[] = table === "robot_v1_strategy_decisions" ? decisions
        : table === "account_order_budget_reservations" ? controls.reservations
          : table === "robot_v1_live_runs" ? controls.successors
            : table === "robot_v1_live_alerts" ? [incident] : [];
      rows = rows.filter(row => Object.entries(eq).every(([key, value]) => row[key] === value)
        && Object.entries(includes).every(([key, values]) => values.includes(row[key]))
        && (!pending || row.result !== "COMPLETED")).slice(0, take);
      return { data: single ? rows[0] ?? null : rows, error: controls.deniedTable === table ? { code: "42501" } : null };
    };
    const chain = { select: () => chain, eq: (key: string, value: unknown) => { eq[key] = value; return chain; },
      is: (key: string, value: unknown) => { eq[key] = value; return chain; },
      in: (key: string, values: unknown[]) => { includes[key] = values; return chain; },
      or: () => { pending = true; return chain; }, limit: (value: number) => { take = value; return chain; },
      abortSignal: () => chain, single: async () => result(true), maybeSingle: async () => result(true),
      then: (done: (value: any) => unknown) => Promise.resolve(result()).then(done),
      update: () => { throw Error("TEST_UNEXPECTED_DATA_MUTATION"); },
      insert: () => { throw Error("TEST_UNEXPECTED_DATA_MUTATION"); },
      upsert: () => { throw Error("TEST_UNEXPECTED_DATA_MUTATION"); } };
    return chain;
  }, rpc: async (name: string, input: Row) => {
    calls.rpc.push({ name, input }); assert.equal(name, "restart_robot_v1_live_cycle");
    assert.equal(input.p_old_run_id, run.id); assert.equal(input.p_lease_owner, run.lease_owner);
    return { error: null, data: [{ id: "successor", previous_run_id: run.id }] };
  } };
  const readOrder = async (_run: Row, client: string, exchange: string) => {
    calls.orders.push({ engine: _run.trading_engine_id, client, exchange });
    if (controls.readError) throw Error(controls.readError);
    return { order: observed.get(client) ?? null };
  };
  const deps: Row = {
    "./monthly-read-recovery": capturedMonthly,
    "node:crypto": awaitlessCrypto(), "./closed-cycle-metadata-recovery": metadata,
    "./strategy-engine": strategy, "./engine-slot-topology": topology, "./robot-v1-live-cycle": cycle,
    "./ath-ladder": { planAthLadder }, "./monthly-slot-policy": { ENTRY_PRIORITY_POLICY, monthlyPeriodKey },
    "./live-executor-transport": { readLiveExecutorOrder: readOrder, readLiveExecutorState: async () => state,
      createLiveExecutorOrder: () => { throw Error("TEST_ORDER_POST_FORBIDDEN"); },
      cancelLiveExecutorOrder: () => { throw Error("TEST_ORDER_CANCEL_FORBIDDEN"); } },
    "./strategy-decision-server": { persistStrategyDecision: async (_service: Row, _scope: Row, _env: string, decision: Row) => {
      calls.persisted.push(decision.decision_id); return decisions.find(row => row.decision_id === decision.decision_id);
    }, dispatchStrategyDecision: async (_service: Row, _scope: Row, _env: string, decisionId: string) => {
      const row = decisions.find(item => item.decision_id === decisionId)!;
      assert.equal(row.result, "PENDING", "A DISPATCHED marker must never be redispatched");
      calls.dispatched.push(decisionId); row.result = "DISPATCHED"; row.dispatched_at = at(0);
    }, completeStrategyDecision: async (_service: Row, _scope: Row, _env: string, decisionId: string) => {
      calls.completed.push(decisionId);
    } },
  };
  const profile = { gain_rate: .03, normal_spacing_rate: .02, post_ath_spacing_rate: .02,
    regime: "NORMAL", config_version: 1, ath_price: 500_000, ath_source: "FIXTURE", transition_key: "fixture" };
  const stub = { ledger, statuses, profile, renew: () => { calls.renew++; if (controls.leaseLost) throw Error("COINOPS_LIVE_LEASE_LOST"); } };
  const exports: Row = {};
  new Function("require", "exports", "stub", compiled + `
    monthly=async()=>stub.statuses; renewLease=async()=>stub.renew(); runRows=async()=>stub.ledger;
    refreshRealAthProfile=async()=>stub.profile; activateQueuedRealProfile=async()=>stub.profile;
    scopedPreparation=async()=>({max_order_notional_brl:100,monthly_target:2});
    exports.prove=assertClosedCycleMetadataRecovery; exports.read=readLogicalCycleDecision;
    exports.restart=restartClosedCycle;
  `)((name: string) => deps[name] ?? {}, exports, stub);
  return { run, scope, ledger, state, statuses, decisions, incident, observed, controls, calls, plan,
    prove: () => exports.prove(service, run, incident, ledger, state) as Promise<string>,
    read: (decisionId: string) => exports.read(service, run, decisionId),
    restart: () => exports.restart(service, run, ledger, state), service };
}

// Synchronous dependency required by the CommonJS VM; no network or credentials.
import * as crypto from "node:crypto";
function awaitlessCrypto() { return crypto; }

test("real closed-cycle proof is stable twice, scoped, read-only and ignores sibling resident TP", async () => {
  const f = fixture(), before = structuredClone([f.ledger, f.decisions, f.state]);
  const first = await f.prove(), second = await f.prove();
  assert.match(first, /^[a-f0-9]{64}$/); assert.equal(first, second);
  assert.equal(f.calls.orders.length, 6); assert.equal(f.calls.renew, 2);
  assert.deepEqual([f.ledger, f.decisions, f.state], before);
  assert.equal(f.calls.rpc.length + f.calls.persisted.length + f.calls.dispatched.length, 0);
  for (const query of f.calls.reads.filter((row: Row) => row.table === "robot_v1_strategy_decisions"))
    for (const [key, value] of Object.entries(f.scope).filter(([key]) => key !== "quote_asset")) assert.equal(query.eq[key], value);
});

test("closed-cycle proof rejects open/partial/missing slots, unsafe orders and incomplete settled lineage", async () => {
  const cases: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => { f.ledger.slots[1].entry_state = "OPEN"; }, f => { f.ledger.slots[1].position_quantity = .000001; },
    f => { f.ledger.slots.pop(); }, f => { f.ledger.slots[1].missed_at = new Date().toISOString(); },
    f => { f.ledger.orders[1].status = "NEW"; }, f => { f.ledger.orders[2].status = "PARTIALLY_FILLED"; },
    f => { f.ledger.orders[0].trades_reconciled = false; }, f => { f.ledger.orders[2].exchange_order_id = null; },
    f => { f.ledger.orders[1].operation_sequence = 2; }, f => { f.ledger.orders[1].slot_id = "sibling-slot"; },
    f => { f.ledger.slots[0].last_credited_sell_client_order_id = "sibling-tp"; },
    f => { f.ledger.orders[0].client_order_id = "other-engine-buy"; },
    f => { f.run.previous_run_id = "predecessor"; }, f => { f.run.last_reconciled_at = f.incident.first_seen_at; },
    f => { f.run.last_reconciled_at = "2999-01-01T00:00:00Z"; }, f => { f.run.status = "PAUSED"; },
  ];
  for (const mutate of cases) { const f = fixture(); mutate(f); await assert.rejects(f.prove()); assert.equal(f.calls.rpc.length, 0); }
});

test("proof rejects changed/unknown logical intents, other pending financial work and absent read authority", async () => {
  const cases: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => { f.decisions[0].result = "PENDING"; f.decisions[0].dispatched_at = null; },
    f => { f.decisions[0].result = "UNKNOWN"; }, f => { f.decisions[0].exchange_ack_at = new Date().toISOString(); },
    f => { f.decisions[0].operation_sequence = 2; }, f => { f.decisions[0].trading_engine_id = "sibling"; },
    f => { f.decisions[0].target_notional = 123; }, f => { f.decisions[0].dispatched_at = new Date().toISOString(); },
    f => { f.decisions.push({ ...f.decisions[0], decision_id: "extra-finance", action_type: "ARM_NEXT_BUY" }); },
    f => { f.controls.reservations.push({ operator_id: "operator", exchange_account_id: "account", trading_engine_id: "engine", acknowledged_at: null }); },
    f => { f.controls.successors.push({ id: "other-run", trading_engine_id: "engine", previous_run_id: "run" }); },
    f => { f.controls.deniedTable = "robot_v1_live_runs"; }, f => { f.controls.deniedTable = "robot_v1_strategy_decisions"; },
    f => { f.controls.readError = "EXECUTOR_PRODUCTION_PERMISSION_DENIED"; }, f => { f.controls.leaseLost = true; },
    f => { for (const status of f.statuses) status.eligibleForNewEntry = false; },
  ];
  for (const mutate of cases) { const f = fixture(); mutate(f); await assert.rejects(f.prove()); assert.equal(f.calls.rpc.length, 0); }
});

test("second proof detects a concurrent fill of the canceled BUY and any native order identity/value divergence", async () => {
  const f = fixture(); await f.prove();
  const last = f.observed.get(f.ledger.orders[2].client_order_id)!;
  last.status = "FILLED"; last.executedQuantity = .00004; last.cumulativeQuoteQuantity = 11.76;
  await assert.rejects(f.prove());
  for (const change of [{ orderId: "wrong" }, { clientOrderId: "sibling" }, { side: "BUY" },
    { price: 300_000 }, { cumulativeQuoteQuantity: 999 }, { executedQuantity: .00005 }]) {
    const unsafe = fixture(), tp = unsafe.observed.get(unsafe.ledger.orders[1].client_order_id)!;
    Object.assign(tp, change); await assert.rejects(unsafe.prove());
  }
});

test("logical decision read is exact-owner and fails closed on permission denial or a missing decision", async () => {
  const f = fixture(), decisionId = f.decisions[0].decision_id;
  assert.equal((await f.read(decisionId)).decision_id, decisionId);
  f.controls.deniedTable = "robot_v1_strategy_decisions"; await assert.rejects(f.read(decisionId));
  f.controls.deniedTable = null; await assert.rejects(f.read("sibling-decision"));
});

test("canonical restart reuses only logical markers; no exchange create/cancel or duplicate marker dispatch", async () => {
  const f = fixture(), sibling = structuredClone(f.state.open_orders);
  assert.equal(await f.restart(), "successor");
  assert.equal(f.calls.dispatched.length, 0); assert.equal(f.calls.persisted.length, 2);
  assert.equal(f.calls.completed.length, 2); assert.equal(f.calls.rpc.length, 1);
  assert.deepEqual(f.state.open_orders, sibling);
  const fresh = fixture(); for (const row of fresh.decisions) { row.result = "PENDING"; row.dispatched_at = null; }
  assert.equal(await fresh.restart(), "successor"); assert.equal(fresh.calls.dispatched.length, 2);
  const blocked = fixture(); blocked.run.engine.engine_kill_switch = true;
  blocked.incident.exchange_account_id = "account"; blocked.incident.trading_engine_id = "engine"; blocked.incident.resolved_at = null;
  assert.equal(await blocked.restart(), null); assert.equal(blocked.calls.rpc.length + blocked.calls.persisted.length, 0);
});
