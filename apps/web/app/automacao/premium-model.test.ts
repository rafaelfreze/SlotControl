import assert from "node:assert/strict";
import test from "node:test";
import { buildPremiumAssets } from "./premium-model.ts";
import { buildPremiumEngine } from "./premium-operator.ts";
import type { Props } from "./automation-mobile";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const AT = new Date(NOW).toISOString();
function fixture(extra: Record<string, unknown> = {}): Props {
  return { balances: [], configs: [], cycles: [], slots: [], operations: [], slotAccounts: [],
    events: [], candles: [], dailyCandles: [], testnet: null, testnetActionError: null,
    testnetRun: null, testnetSlots: [], testnetOrders: [], testnetEvents: [], ...extra } as unknown as Props;
}
const order = (extra: Record<string, unknown> = {}) => ({
  client_order_id: "coinops-order", exchange_order_id: "exchange-order", slot_number: 1,
  side: "BUY", purpose: "ENTRY", status: "NEW", price: 90, requested_quantity: 1, requested_quote: null,
  executed_quantity: 0, cumulative_quote: 0, revision: 0, operation_sequence: 1,
  created_at: AT, updated_at: AT, ...extra,
});

function fundingHoldFixture(): Props {
  const slots = Array.from({ length: 25 }, (_, index) => ({ slot_number: index + 1,
    entry_state: "PLANNED", target_buy_price: 100, operational_rank: index + 1,
    post_ath_group: null, post_ath_group_rank: null, operation_sequence: 1,
    position_quantity: 0, position_committed_brl: 0, missed_at: null }));
  return fixture({ livePreparation: { executor: { gate: "LIVE_EXECUTOR_ACTIVE" },
    configs: [{ asset: "BTC", max_total_exposure_brl: 450, live_enabled: true, kill_switch: false }],
    sizing: [{ asset: "BTC", priceBrl: 100 }] }, liveAssetData: { BTC: {
    run: { id: "run", status: "ACTIVE", symbol: "BTCBRL", entry_regime: "NORMAL", last_reconciled_at: AT,
      last_error: null, gain_rate: .012, entry_spacing: .02 }, slots,
    accounts: slots.map((slot) => ({ slot_number: slot.slot_number, balance_brl: 18, market_pnl_brl: 0,
      manual_gain_brl: 0, contribution_brl: 18, fees_brl: 0, gain_count: 0 })), monthlyGains: [], orders: [], events: [],
    alerts: [{ code: "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", severity: "WARNING", last_seen_at: AT }],
  } } });
}

test("REAL presentation shows confirmed lifetime/cumulative target and separate monthly counter", () => {
  const data = fundingHoldFixture(), live = data.liveAssetData!.BTC!;
  live.slotGoalPolicy = { policy: "CUMULATIVE_LIFETIME_V1", anchor_at: "2026-09-24T05:14:21Z",
    schedule: [{ effective_period: "2026-09", monthly_target: 7, source: "FIRST_BUY" }] };
  live.monthlyGains = [{ slot_number: 1, lifetime_gain_count: 7, monthly_gain_count: 0 }];
  const result = buildPremiumAssets(data,"REAL",Date.parse("2026-11-03T12:00:00Z"))[0];
  assert.equal(result.goal,21);assert.equal(result.slots[0].gains,7);
  assert.equal(result.slots[0].monthlyGains,0);assert.equal(result.slots[0].cumulativeGoal?.cycleMonth,3);
  assert.equal(result.slots[0].cumulativeGoal?.nextTarget,28);
  assert.equal(result.slots[0].targetReached,false);
});

/** A resumed engine can retain crossed, never-submitted levels in its ledger.
 * Those facts are audit history, not evidence of a current trading failure. */
function historicalMissedLiveFixture(): Props {
  const slots = Array.from({ length: 25 }, (_, index) => ({ slot_number: index + 1,
    entry_state: index < 6 ? "OPEN" : index < 8 ? "MISSED" : index === 8 ? "ARMED" : "PLANNED",
    target_buy_price: 500 - index * 10, operational_rank: index + 1,
    post_ath_group: null, post_ath_group_rank: null, operation_sequence: 1,
    position_quantity: index < 6 ? .02 : 0,
    position_committed_quote: index < 6 ? 10.66 : 0,
    missed_at: index >= 6 && index < 8 ? new Date(NOW - 300_000).toISOString() : null }));
  return fixture({ engineContext: {
    operator_id: "00000000-0000-0000-0000-000000000001",
    exchange_account_id: "00000000-0000-0000-0000-000000000002",
    trading_engine_id: "00000000-0000-0000-0000-000000000003",
    account_display_name: "Renato", environment: "REAL", symbol: "SOLBRL", base_asset: "SOL",
    quote_asset: "BRL", is_legacy_default: false, legacy_compatible: false,
    global_kill_switch: false, account_kill_switch: false, engine_kill_switch: false,
    strategy_config_pending: false, status: "ACTIVE", hard_cap_quote: 275,
    ath_reference_symbol: "SOLBRL", executor_shard_id: "executor-02",
  }, nativeLiveControl: { liveEnabled: true, killSwitch: false,
    executor: { gate: "LIVE_EXECUTOR_ACTIVE" } },
  livePreparation: { configs: [], sizing: [{ asset: "SOL", priceBrl: 540,
    rules: { quantityStep: .001 } }] },
  liveAssetData: { SOL: {
    run: { id: "resumed-renato", status: "ACTIVE", symbol: "SOLBRL", entry_regime: "NORMAL",
      last_reconciled_at: AT, last_error: null, gain_rate: .055, entry_spacing: .03 }, slots,
    accounts: slots.map((slot) => ({ slot_number: slot.slot_number, balance_quote: 11,
      market_pnl_quote: 0, contribution_quote: 11, fees_quote: 0, gain_count: 0 })),
    monthlyGains: [],
    orders: [
      ...slots.slice(0, 6).map((slot) => order({ client_order_id: `renato-tp-${slot.slot_number}`,
        exchange_order_id: `exchange-tp-${slot.slot_number}`, slot_number: slot.slot_number,
        side: "SELL", purpose: "TP", price: 562.315, requested_quantity: .02 })),
      order({ client_order_id: "renato-next-buy", exchange_order_id: "exchange-next-buy",
        slot_number: 9, price: 420, requested_quantity: .02, reserved_notional_quote: 8.4 }),
    ],
    events: [{ event_type: "MISSED_LEVEL", slot_number: 7,
      observed_at: new Date(NOW - 300_000).toISOString(),
      details: { target_price: 440, observed_floor: 430, reason: "NO_RESIDENT_BUY_AT_OBSERVATION" } }],
    alerts: [],
  } } });
}

test("resumed LIVE engine with six protected positions and one BUY keeps crossed levels as history, not unhealthy status", () => {
  const data = historicalMissedLiveFixture();
  const before = structuredClone(data);
  const model = buildPremiumAssets(data, "REAL", NOW)[1];
  assert.equal(model.status, "ACTIVE");
  assert.equal(model.openCount, 6); assert.equal(model.tpCount, 6); assert.equal(model.nextCount, 1);
  assert.deepEqual(model.health, { healthy: true, tone: "ok", label: "OPERACIONAL",
    reason: "Ciclo reconciliado; posições protegidas." });
  assert.equal(model.activeIssueCount, 0);
  assert.equal(model.events[0].type, "MISSED_LEVEL");
  assert.equal(model.events[0].slotNumber, 7);
  assert.deepEqual(model.events[0].details, data.liveAssetData!.SOL!.events[0].details);
  assert.equal(model.slots[6].state, "MISSED", "do not invent a planned or filled state");
  assert.equal((model.raw as { slots: Array<{ missed_at: string | null }> }).slots[6]!.missed_at,
    before.liveAssetData!.SOL!.slots[6].missed_at);
  assert.deepEqual(data, before, "presentation must not resolve, erase or mutate ledger history");
});

test("optional missed-level event history is not required to certify fresh complete LIVE core evidence", () => {
  const data = historicalMissedLiveFixture();
  data.liveAssetData!.SOL!.events = [];
  const model = buildPremiumAssets(data, "REAL", NOW)[1];
  assert.equal(model.health.healthy, true);
  assert.equal(model.slots[6].state, "MISSED");
  assert.equal(data.liveAssetData!.SOL!.slots[6].missed_at, new Date(NOW - 300_000).toISOString());
});

test("historical crossed levels never hide present LIVE faults or missing protection", async (t) => {
  const cases: Array<[string, (data: Props) => void]> = [
    ["last_error", (data) => { data.liveAssetData!.SOL!.run.last_error = "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN"; }],
    ["critical alert", (data) => { data.liveAssetData!.SOL!.alerts.push({ code: "CURRENT_FAULT", severity: "CRITICAL", last_seen_at: AT }); }],
    ["missing TP", (data) => { data.liveAssetData!.SOL!.orders.shift(); }],
    ["duplicate TP", (data) => { data.liveAssetData!.SOL!.orders.push({ ...data.liveAssetData!.SOL!.orders[0], client_order_id: "duplicate-tp" }); }],
    ["insufficient TP quantity", (data) => { data.liveAssetData!.SOL!.orders[0].requested_quantity = .01; }],
    ["duplicate BUY", (data) => { data.liveAssetData!.SOL!.orders.push({ ...data.liveAssetData!.SOL!.orders[6], client_order_id: "duplicate-buy" }); }],
    ["missing physical slot", (data) => { data.liveAssetData!.SOL!.slots.pop(); }],
    ["duplicate physical slot", (data) => { data.liveAssetData!.SOL!.slots[24].slot_number = 24; }],
    ["missing account", (data) => { data.liveAssetData!.SOL!.accounts.pop(); }],
    ["cap exceeded", (data) => { data.engineContext!.hard_cap_quote = 50; }],
    ["stale reconciliation", (data) => { data.liveAssetData!.SOL!.run.last_reconciled_at = new Date(NOW - 180_001).toISOString(); }],
    ["future reconciliation", (data) => { data.liveAssetData!.SOL!.run.last_reconciled_at = new Date(NOW + 60_001).toISOString(); }],
    ["paused run", (data) => { data.liveAssetData!.SOL!.run.status = "PAUSED"; }],
    ["entry gate closed", (data) => { data.nativeLiveControl!.killSwitch = true; }],
    ["live disabled", (data) => { data.nativeLiveControl!.liveEnabled = false; }],
    ["executor attention", (data) => { data.nativeLiveControl!.executor!.gate = "ATTENTION"; }],
  ];
  for (const [name, mutate] of cases) await t.test(name, () => {
    const data = historicalMissedLiveFixture(); mutate(data);
    const model = buildPremiumAssets(data, "REAL", NOW)[1];
    assert.equal(model.health.healthy, false);
    assert.notEqual(model.health.label, "OPERACIONAL");
    assert.equal(model.events[0].type, "MISSED_LEVEL");
  });
});

test("a BNB advisory preserves operational health and an independent Spot shortage stays visible", () => {
  for (const [code, label, reason] of [
    ["COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", "AGUARDANDO SALDO", /saldo Spot em BRL/],
    ["COINOPS_LIVE_BNB_FEE_RESERVE_MISSING", "BNB BAIXO", /O motor continua operando com as taxas Spot/],
  ] as const) {
    const data = historicalMissedLiveFixture();
    data.liveAssetData!.SOL!.alerts.push({ code, severity: "WARNING", last_seen_at: AT });
    const model = buildPremiumAssets(data, "REAL", NOW)[1];
    assert.equal(model.health.healthy, label === "BNB BAIXO");
    assert.equal(model.health.label, label);
    assert.match(model.health.reason, reason);
    assert.equal(model.activeIssueCount, 1); assert.equal(model.alerts[0].code, code);
  }
  const data = historicalMissedLiveFixture();
  data.liveAssetData!.SOL!.alerts.push(
    { code: "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", severity: "WARNING", last_seen_at: AT },
    { code: "COINOPS_LIVE_BNB_FEE_RESERVE_MISSING", severity: "WARNING", last_seen_at: AT });
  const combined = buildPremiumAssets(data, "REAL", NOW)[1].health;
  assert.equal(combined.healthy, false);
  assert.equal(combined.label, "AGUARDANDO SALDO · BNB BAIXO");
  assert.match(combined.reason, /Spot em BRL.*BNB para desconto/);
  data.liveAssetData!.SOL!.alerts.push({ code: "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN", severity: "CRITICAL", last_seen_at: AT });
  assert.equal(buildPremiumAssets(data, "REAL", NOW)[1].health.label, "REVISAR LIVE");
});

test("six residual positions wait for LOT_SIZE without a false TP gap, then confirm dust", () => {
  const data = historicalMissedLiveFixture(), live = data.liveAssetData!.SOL!;
  for (const slot of live.slots.slice(0, 6)) slot.position_quantity = .02094;
  data.livePreparation = null;
  const unknown = buildPremiumAssets(data, "REAL", NOW)[1];
  assert.equal(unknown.health.healthy, false);
  assert.equal(unknown.health.tone, "attention");
  assert.equal(unknown.health.label, "VERIFICANDO COBERTURA DE TP");
  assert.match(unknown.health.reason, /tamanho de lote da Binance/);
  live.displayQuantityStep = .001;
  const confirmed = buildPremiumAssets(data, "REAL", NOW)[1];
  assert.equal(confirmed.health.label, "OPERACIONAL");
  assert.equal(confirmed.activeIssueCount, 0);
  live.slots[0].position_quantity = .021;
  assert.equal(buildPremiumAssets(data, "REAL", NOW)[1].health.label, "REVISAR LIVE");
  live.displayQuantityStep = null;
  live.orders.shift();
  assert.equal(buildPremiumAssets(data, "REAL", NOW)[1].health.label, "REVISAR LIVE");
});

test("historical missed levels cannot bypass parent controls or a pending strategy update", () => {
  const data = historicalMissedLiveFixture(), context = data.engineContext!;
  assert.equal(buildPremiumEngine(data, context, NOW).health.healthy, true);
  for (const patch of [{ global_kill_switch: true }, { account_kill_switch: true },
    { engine_kill_switch: true }, { status: "INACTIVE" }, { strategy_config_pending: true }]) {
    const model = buildPremiumEngine(data, { ...context, ...patch }, NOW);
    assert.equal(model.health.healthy, false);
    assert.notEqual(model.health.label, "OPERACIONAL");
    assert.equal(model.events[0].type, "MISSED_LEVEL");
  }
});

test("same-account same-symbol cross-shard history cannot soften a sibling engine fault", () => {
  const first = historicalMissedLiveFixture(), second = historicalMissedLiveFixture();
  second.engineContext = { ...second.engineContext!,
    trading_engine_id: "00000000-0000-0000-0000-000000000004", executor_shard_id: "executor-03" };
  second.liveAssetData!.SOL!.run.id = "sibling-engine-run";
  second.liveAssetData!.SOL!.run.last_error = "COINOPS_LIVE_RECONCILE_ORDERS_FAILED";
  const a = buildPremiumEngine(first, first.engineContext!, NOW);
  const b = buildPremiumEngine(second, second.engineContext, NOW);
  assert.equal(a.accountId, b.accountId); assert.equal(a.symbol, b.symbol);
  assert.notEqual(a.engineId, b.engineId); assert.notEqual(a.executorShardId, b.executorShardId);
  assert.equal(a.health.healthy, true); assert.equal(a.activeIssueCount, 0);
  assert.equal(b.health.healthy, false); assert.equal(b.activeIssueCount, 1);
  assert.equal(b.health.reason, "COINOPS_LIVE_RECONCILE_ORDERS_FAILED");
  assert.equal(a.events[0].type, "MISSED_LEVEL"); assert.equal(b.events[0].type, "MISSED_LEVEL");
});
test("known funding hold is waiting for cash, never healthy or a financial pause", () => {
  const model = buildPremiumAssets(fundingHoldFixture(), "REAL", NOW)[0];
  assert.equal(model.health.label, "AGUARDANDO SALDO"); assert.equal(model.health.tone, "attention");
  assert.equal(model.health.healthy, false); assert.equal(model.status, "ACTIVE");
});
test("critical errors, stale reads and missing TP cannot hide behind a funding warning", () => {
  for (const mutate of [
    (data: Props) => { data.liveAssetData!.BTC!.run.last_error = "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN"; },
    (data: Props) => { data.liveAssetData!.BTC!.alerts.push({ code: "FAULT", severity: "CRITICAL", last_seen_at: AT }); },
    (data: Props) => { data.liveAssetData!.BTC!.run.last_reconciled_at = new Date(NOW - 200_000).toISOString(); },
    (data: Props) => { data.liveAssetData!.BTC!.slots[0].entry_state = "OPEN"; data.liveAssetData!.BTC!.slots[0].position_quantity = 1; },
    (data: Props) => { data.liveAssetData!.BTC!.slots.pop(); },
    (data: Props) => { data.liveAssetData!.BTC!.orders.push(order({ status: "PREPARED" })); },
    (data: Props) => { data.liveAssetData!.BTC!.orders.push(order({ status: "FILLED", executed_quantity: 1, trades_reconciled: false })); },
  ]) {
    const data = fundingHoldFixture(); mutate(data);
    assert.notEqual(buildPremiumAssets(data, "REAL", NOW)[0].health.label, "AGUARDANDO SALDO");
  }
});

test("empty evidence stays unavailable and never inherits another environment's capital", () => {
  for (const environment of ["REAL", "SHADOW", "TESTNET"] as const) {
    const assets = buildPremiumAssets(fixture({ balances: [{ asset: "BTC", total: 50 }] }), environment, NOW);
    assert.equal(assets.length, 2);
    assert.equal(assets[0].capital, null);
    assert.equal(assets[0].realizedPnl, null);
    assert.equal(assets[0].price, null);
    assert.equal(assets[0].health.healthy, false);
  }
});

test("LIVE uses CoinOps position only, actual fill price, remaining BUY reservation and per-slot goals", () => {
  const slots = Array.from({ length: 25 }, (_, index) => ({ slot_number: index + 1,
    entry_state: index === 0 ? "OPEN" : index === 1 ? "ARMED" : "PLANNED",
    target_buy_price: 95, operational_rank: index + 1, post_ath_group: null,
    post_ath_group_rank: null, operation_sequence: 1, position_quantity: index === 0 ? 1 : 0,
    position_committed_brl: index === 0 ? 100 : 0, missed_at: null }));
  const accounts = slots.map((row) => ({ slot_number: row.slot_number, balance_brl: 18,
    contribution_brl: row.slot_number === 1 ? 8 : 0,
    market_pnl_brl: 0, fees_brl: 0, gain_count: row.slot_number === 1 ? 7 : 0,
    manual_gain_brl: 0, dust_quantity: 0, dust_cost_brl: 0 }));
  const data = fixture({ balances: [{ asset: "BTC", total: 100 }],
    livePreparation: { executor: { gate: "LIVE_EXECUTOR_ACTIVE" }, configs: [{ asset: "BTC", max_total_exposure_brl: 450, regime: "NORMAL" }],
      sizing: [{ asset: "BTC", priceBrl: 110 }] },
    liveAssetData: { BTC: { run: { id: "real-btc", status: "ACTIVE", symbol: "BTCBRL",
      entry_regime: "NORMAL", last_reconciled_at: AT, last_error: null, gain_rate: .012, entry_spacing: .01 },
      slots, accounts, monthlyGains: [{ slot_number: 1, monthly_gain_count: 7, lifetime_gain_count: 7 }],
      selectiveAllocations: [{ slot_number: 1, amount_quote: 10, status: "PENDING" }],
      events: [], alerts: [], orders: [
        order({ client_order_id: "filled", status: "FILLED", price: null, executed_quantity: 1, cumulative_quote: 100 }),
        order({ client_order_id: "tp", side: "SELL", purpose: "TP", price: 101.2 }),
        order({ client_order_id: "next", slot_number: 2, price: 90, requested_quantity: 1,
          executed_quantity: .25, cumulative_quote: 22.5, status: "PARTIALLY_FILLED" }),
      ] } } });
  const [btc, sol] = buildPremiumAssets(data, "REAL", NOW);
  assert.equal(btc.committed, 100);
  assert.equal(btc.reserved, 67.5);
  assert.equal(btc.exposure, 167.5);
  assert.equal(btc.capital, 450);
  assert.equal(btc.freeCapital, 282.5);
  assert.equal(btc.slots[0].quantity, 1);
  assert.equal(btc.slots[0].entryPrice, 100);
  assert.equal(btc.slots[0].balance, 18, "current value already includes applied contribution");
  assert.equal(btc.slots[0].contributed, 8);
  assert.equal(btc.slots[0].pendingContribution, 10);
  assert.equal(btc.slots[0].valueAfterPending, 28, "only pending capital is added to the current value");
  assert.equal(btc.openPnl, 10);
  assert.equal(btc.tpCount, 1);
  assert.equal(btc.nextCount, 1);
  assert.equal(btc.slots[0].targetReached, true);
  assert.equal(btc.slots[0].state, "OPEN");
  assert.equal(btc.slots[0].nextAction, "Aguardar TP");
  assert.equal(btc.slots[0].eligible, false);
  assert.equal(btc.health.healthy, true);
  assert.equal(sol.capital, null);

  for (const state of ["TP_ACTIVE", "PARTIALLY_FILLED"]) {
    const partial = structuredClone(data);
    partial.liveAssetData!.BTC!.slots[0].entry_state = state;
    const projected = buildPremiumAssets(partial, "REAL", NOW)[0];
    assert.equal(projected.slots[0].state, "OPEN");
    assert.equal(projected.slots[0].entryPrice, 100);
    assert.equal(projected.slots[0].openPnl, 10);
  }

  const persistedReserve = structuredClone(data);
  persistedReserve.liveAssetData!.BTC!.orders[2].reserved_notional_brl = "105";
  const persisted = buildPremiumAssets(persistedReserve, "REAL", NOW)[0];
  assert.equal(persisted.reserved, 82.5);
  assert.equal(persisted.exposure, 182.5);
  assert.equal(persisted.orders[2].at, AT);

  persistedReserve.liveAssetData!.BTC!.orders[2].reserved_notional_brl = "0";
  assert.equal(buildPremiumAssets(persistedReserve, "REAL", NOW)[0].reserved, 0);

  const duplicate = structuredClone(data);
  duplicate.liveAssetData!.BTC!.orders.push({ ...duplicate.liveAssetData!.BTC!.orders[1], client_order_id: "duplicate-tp" });
  assert.equal(buildPremiumAssets(duplicate, "REAL", NOW)[0].health.tone, "error");

  const uncovered = structuredClone(data);
  uncovered.liveAssetData!.BTC!.displayQuantityStep = .00001;
  uncovered.liveAssetData!.BTC!.orders[1].requested_quantity = .5;
  assert.equal(buildPremiumAssets(uncovered, "REAL", NOW)[0].health.tone, "error");

  const unhealthyExecutor = structuredClone(data);
  unhealthyExecutor.livePreparation!.executor.gate = "ATTENTION";
  assert.equal(buildPremiumAssets(unhealthyExecutor, "REAL", NOW)[0].health.healthy, false);

  const brokenCap = structuredClone(data);
  brokenCap.livePreparation!.configs[0].max_total_exposure_brl = 150;
  assert.equal(buildPremiumAssets(brokenCap, "REAL", NOW)[0].health.tone, "error");
});

test("LIVE prepared TP is not claimed resident or protective", () => {
  const data = fixture({ liveAssetData: { BTC: {
    run: { id: "run", status: "ACTIVE", entry_regime: "NORMAL", last_reconciled_at: AT, last_error: null },
    slots: [{ slot_number: 1, entry_state: "OPEN", target_buy_price: 100, position_quantity: 1,
      position_committed_brl: 100, operation_sequence: 1 }],
    accounts: [{ slot_number: 1, balance_brl: 100, market_pnl_brl: 0, fees_brl: 0, gain_count: 0 }],
    monthlyGains: [], events: [], alerts: [],
    orders: [order({ side: "SELL", purpose: "TP", status: "PREPARED", exchange_order_id: null })],
  } } });
  const btc = buildPremiumAssets(data, "REAL", NOW)[0];
  assert.equal(btc.tpCount, 0);
  assert.equal(btc.orders[0].resident, false);
  assert.equal(btc.health.tone, "error");
});

test("native USDT LIVE uses its own executor, preparation gates and quote ledger", () => {
  const slots = Array.from({ length: 25 }, (_, index) => ({ slot_number: index + 1,
    entry_state: index === 0 ? "OPEN" : index === 1 ? "ARMED" : "PLANNED",
    target_buy_price: 80, operational_rank: index + 1, post_ath_group: null,
    post_ath_group_rank: null, operation_sequence: 1, position_quantity: index === 0 ? .1 : 0,
    position_committed_brl: 0, position_committed_quote: index === 0 ? 10 : 0, missed_at: null }));
  const accounts = slots.map((row) => ({ slot_number: row.slot_number, balance_brl: 0,
    balance_quote: 16.76, market_pnl_brl: 0, market_pnl_quote: 0,
    contribution_quote: row.slot_number === 1 ? 5 : 0,
    fees_brl: 0, fees_quote: 0, gain_count: 0 }));
  const input = fixture({ engineContext: { environment: "REAL", legacy_compatible: false,
    hard_cap_quote: 419 }, nativeLiveControl: { liveEnabled: true, killSwitch: false,
      executor: { gate: "LIVE_EXECUTOR_ACTIVE" } }, liveAssetData: { BTC: {
        run: { id: "thyely-btc", status: "ACTIVE", entry_regime: "NORMAL",
          last_reconciled_at: AT, last_error: null, gain_rate: .012, entry_spacing: .02 },
        slots, accounts, selectiveAllocations: [{ slot_number: 1, amount_quote: 10, status: "PENDING" }],
        monthlyGains: [], events: [], alerts: [], orders: [
          order({ client_order_id: "filled", status: "FILLED", executed_quantity: .1, cumulative_quote: 10 }),
          order({ client_order_id: "tp", side: "SELL", purpose: "TP", price: 101.2, requested_quantity: .1 }),
          order({ client_order_id: "next", slot_number: 2, price: 80,
            requested_quantity: .2, requested_quote: 16, reserved_notional_brl: 0,
            reserved_notional_quote: 16 }),
        ] } } });
  const native = buildPremiumAssets(input, "REAL", NOW)[0];
  assert.equal(native.health.healthy, true);
  assert.equal(native.cap, 419);
  assert.ok(Math.abs(native.capital! - 419) < 1e-9);
  assert.equal(native.committed, 10);
  assert.equal(native.reserved, 16);
  assert.equal(native.exposure, 26);
  assert.equal(native.slots[0].contributed, 5);
  assert.equal(native.slots[0].pendingContribution, 10);
  assert.equal(native.slots[0].valueAfterPending, 26.76);
  const noExecutor = structuredClone(input);
  noExecutor.nativeLiveControl!.executor!.gate = "ATTENTION";
  assert.equal(buildPremiumAssets(noExecutor, "REAL", NOW)[0].health.healthy, false);
  const paused = structuredClone(input);
  paused.nativeLiveControl!.killSwitch = true;
  assert.equal(buildPremiumAssets(paused, "REAL", NOW)[0].health.healthy, false);
  const exceeded = structuredClone(input);
  exceeded.engineContext!.hard_cap_quote = 25;
  assert.equal(buildPremiumAssets(exceeded, "REAL", NOW)[0].health.tone, "error");
});

test("Testnet preserves immutable cycle totals and does not reserve PREPARED intentions", () => {
  const slot = { slot_number: 1, entry_state: "PLANNED", target_buy_price: 90,
    balance_usdc: 10.5, gain_count: 1, net_profit_usdc: .5, missed_at: null,
    operation_sequence: 2, entry_origin: "REENTRY" };
  const data = fixture({ testnetAssetData: { BTC: {
    run: { id: "test-current", status: "ACTIVE", symbol: "BTCUSDC", last_reconciled_at: AT,
      last_error: null, slot_notional_usdc: 10, gain_rate: .005, entry_spacing: .01 },
    slots: [slot], orders: [order({ exchange_order_id: null, status: "PREPARED", operation_sequence: 2 })], events: [],
    history: [{ run: { id: "test-history" }, slots: [{ ...slot, gain_count: 3, net_profit_usdc: 1.5 }], orders: [] }],
  } } });
  const btc = buildPremiumAssets(data, "TESTNET", NOW)[0];
  assert.equal(btc.capital, 10.5);
  assert.equal(btc.realizedPnl, 2);
  assert.equal(btc.gains, 4);
  assert.equal(btc.monthlyGains, null);
  assert.equal(btc.reserved, 0);
  assert.equal(btc.orders[0].resident, false);
  assert.equal(btc.slots[0].state, "REENTRY_WAITING");
  assert.equal(btc.price, null);
});

test("Shadow presentation does not turn virtual orders into Binance-resident orders", () => {
  const data = fixture({ configs: [{ id: "cfg", asset: "BTC", execution_mode: "SHADOW",
    last_market_price: 110, last_engine_at: AT, gain_rate: .005, entry_spacing: .01,
    grid_status: "VALID", kill_switch: false, pause_new_entries: false }],
    cycles: [{ id: "cycle", config_id: "cfg", asset: "BTC", status: "POSITIONS_ACTIVE", started_at: AT }],
    slots: [{ id: "slot", cycle_id: "cycle", slot_number: 1, status: "TP_ACTIVE",
      entry_state: "NONE", operation_sequence: 1, buy_client_order_id: "virtual-buy",
      sell_client_order_id: "virtual-tp", requested_quantity: 1, executed_quantity: 1,
      average_fill_price: 100, buy_price: 99, take_profit_price: 100.5, buy_triggered_at: AT }],
    slotAccounts: [{ config_id: "cfg", slot_number: 1, initial_balance_usdc: 100,
      balance_usdc: 100, gain_count: 0, gross_profit_usdc: 0, net_profit_usdc: 0, fees_usdc: 0 }],
  });
  const btc = buildPremiumAssets(data, "SHADOW", NOW)[0];
  assert.equal(btc.openPnl, 10);
  assert.equal(btc.orders.length, 2);
  assert.equal(btc.orders.every((row) => !row.resident), true);
  assert.equal(btc.orders[1].status, "VIRTUAL_TP");
  assert.equal(btc.slots[0].physicalId, "SHADOW:cfg:1");
  assert.equal(btc.monthlyGains, null);
});

test("Shadow freshness respects its five-minute cron cadence plus one-minute tolerance", () => {
  const data = fixture({ configs: [{ id: "cfg", asset: "BTC", execution_mode: "SHADOW",
    last_market_price: 110, last_engine_at: new Date(NOW - 240_000).toISOString(),
    gain_rate: .005, entry_spacing: .01, grid_status: "VALID", kill_switch: false, pause_new_entries: false }],
    cycles: [{ id: "cycle", config_id: "cfg", asset: "BTC", status: "POSITIONS_ACTIVE", started_at: AT }],
    slots: Array.from({ length: 25 }, (_, index) => ({ id: `slot-${index + 1}`, cycle_id: "cycle",
      slot_number: index + 1, status: index === 0 ? "TP_ACTIVE" : "PENDING", entry_state: index === 1 ? "ARMED" : "PLANNED",
      operation_sequence: 1, buy_client_order_id: `virtual-buy-${index + 1}`,
      sell_client_order_id: index === 0 ? "virtual-tp" : null, requested_quantity: 1,
      executed_quantity: index === 0 ? 1 : 0, average_fill_price: index === 0 ? 100 : null,
      buy_price: 100, take_profit_price: index === 0 ? 100.5 : null })),
    slotAccounts: Array.from({ length: 25 }, (_, index) => ({ config_id: "cfg", slot_number: index + 1,
      initial_balance_usdc: 100, balance_usdc: 100, gain_count: 0, gross_profit_usdc: 0,
      net_profit_usdc: 0, fees_usdc: 0 })),
  });
  assert.equal(buildPremiumAssets(data, "SHADOW", NOW)[0].health.healthy, true);
  data.configs[0].last_engine_at = new Date(NOW - 360_000).toISOString();
  assert.equal(buildPremiumAssets(data, "SHADOW", NOW)[0].health.healthy, true);
  data.configs[0].last_engine_at = new Date(NOW - 361_000).toISOString();
  assert.equal(buildPremiumAssets(data, "SHADOW", NOW)[0].health.tone, "attention");
  assert.equal(buildPremiumAssets(data, "SHADOW", NOW)[0].health.healthy, false);
});

test("a historical filled Testnet TP is never presented as current protection", () => {
  const data = fixture({ testnetAssetData: { BTC: {
    run: { id: "test", status: "ACTIVE", symbol: "BTCUSDC", last_reconciled_at: AT, slot_notional_usdc: 10 },
    slots: [{ slot_number: 1, entry_state: "OPEN", target_buy_price: 100, balance_usdc: 10,
      gain_count: 0, net_profit_usdc: 0, missed_at: null, operation_sequence: 1 }],
    orders: [order({ client_order_id: "buy", status: "FILLED", executed_quantity: 1, cumulative_quote: 100 }),
      order({ client_order_id: "old-sell", side: "SELL", purpose: "TP", status: "FILLED",
        price: 101, requested_quantity: .5, executed_quantity: .5, cumulative_quote: 50.5 })],
    events: [], history: [],
  } } });
  const btc = buildPremiumAssets(data, "TESTNET", NOW)[0];
  assert.equal(btc.slots[0].quantity, .5);
  assert.equal(btc.slots[0].tpPrice, null);
  assert.equal(btc.tpCount, 0);
  assert.equal(btc.health.healthy, false);
});

test("Testnet partially filled BUY/TP shows remaining net position and reserves only unfilled BUY", () => {
  const data = fixture({ testnet: { ok: true, probes: [{ symbol: "BTCUSDC", available: true, market: { price: 105 } }] },
    testnetAssetData: { BTC: {
      run: { id: "test-partial", status: "ACTIVE", symbol: "BTCUSDC", last_reconciled_at: AT, slot_notional_usdc: 100 },
      slots: [{ slot_number: 1, entry_state: "OPEN", target_buy_price: 100, balance_usdc: 100,
        gain_count: 0, net_profit_usdc: 0, missed_at: null, operation_sequence: 1 }],
      orders: [order({ client_order_id: "partial-buy", status: "PARTIALLY_FILLED", price: 100,
        requested_quantity: 1, executed_quantity: .6, cumulative_quote: 60, fee_base: .01, fee_quote: .03 }),
      order({ client_order_id: "partial-tp", side: "SELL", purpose: "TP", status: "PARTIALLY_FILLED",
        price: 101, requested_quantity: .59, executed_quantity: .2, cumulative_quote: 20.2 })],
      events: [], history: [],
    } } });
  const btc = buildPremiumAssets(data, "TESTNET", NOW)[0];
  const expectedPosition = (.6 - .01 - .2);
  const expectedCost = 60.03 * expectedPosition / .59;
  assert.equal(btc.slots[0].state, "OPEN");
  assert.ok(Math.abs(btc.slots[0].quantity! - .39) < 1e-10);
  assert.equal(btc.reserved, 40);
  assert.ok(Math.abs(btc.committed! - expectedCost) < 1e-10);
  assert.ok(Math.abs(btc.exposure! - expectedCost - 40) < 1e-10);
  assert.ok(Math.abs(btc.openPnl! - (expectedPosition * 105 - expectedCost)) < 1e-10);
  assert.equal(btc.tpCount, 1);
  assert.equal(btc.slots[0].tpPrice, 101);

  data.testnetAssetData!.BTC!.orders[0].fee_other = [{ asset: "BNB", amount: ".001" }];
  assert.equal(buildPremiumAssets(data, "TESTNET", NOW)[0].openPnl, null);
});
