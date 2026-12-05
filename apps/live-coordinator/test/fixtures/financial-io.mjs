import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const uuid = (prefix, n) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const clone = value => structuredClone(value);
export function createFixture({ count = 18, ioMs = 1, strategyVersion, priorityPolicy, clientId, lostAuditAck = false }) {
  const scope = { product_id: uuid("0", 1), tenant_id: uuid("0", 2), user_id: uuid("0", 3), operator_id: uuid("0", 4) };
  const now = () => new Date().toISOString();
  const tables = { operators: [{ ...scope, id: scope.operator_id, status: "ACTIVE", kill_switch: false }],
    exchange_accounts: [], trading_engines: [], robot_v1_live_runs: [], robot_v1_live_preparations: [],
    robot_v1_live_events: [], robot_v1_live_alerts: [], robot_v1_ath_profiles: [], account_quote_caps: [],
    robot_v1_live_slots: [], robot_v1_live_orders: [] };
  const ledgers = new Map(), dictionaryRequests = [], stats = { db_reads: 0, metadata_writes: 0, client_factory_calls: 0,
    clients_created: 1, state_reads: 0, order_reads: 0, batch_reads: 0, market_reads: 0,
    active_io: 0, peak_io: 0, financial_writes: 0, financial_attempts: 0, control_writes: [], unexpected: [],
    full_dictionary_reads: 0, dictionary_reuses: 0 };
  let ioSequence = 0;
  async function io() { stats.active_io++; stats.peak_io = Math.max(stats.peak_io, stats.active_io);
    const latency = typeof ioMs === "function" ? ioMs(++ioSequence) : ioMs;
    try { if (latency) await delay(latency); } finally { stats.active_io--; } }
  for (let index = 0; index < count; index++) {
    const account = uuid("1", Math.floor(index / 2) + 1), engineId = uuid("2", index + 1), runId = uuid("3", index + 1);
    if (!tables.exchange_accounts.some(a => a.id === account)) tables.exchange_accounts.push({ id: account,
      operator_id: scope.operator_id, display_name: `OFFLINE-${index}`, status: "ACTIVE", is_legacy_default: false, kill_switch: false });
    if (!tables.account_quote_caps.some(a => a.exchange_account_id === account)) tables.account_quote_caps.push({
      operator_id: scope.operator_id, exchange_account_id: account, quote_asset: "BRL", hard_cap_quote: 10000 });
    const engine = { ...scope, id: engineId, exchange_account_id: account, environment: "REAL", symbol: "SOLBRL",
      base_asset: "SOL", quote_asset: "BRL", status: "ACTIVE", kill_switch: false, strategy_config_pending: false,
      hard_cap_quote: 2500, legacy_compatible: false, ath_reference_symbol: "SOLBRL", slot_count: 25,
      executor_shard_id: count === 10 ? "executor-02" : index < Math.min(8, count) ? "executor-01" : "executor-02" };
    tables.trading_engines.push(engine);
    const owner = { ...scope, exchange_account_id: account, trading_engine_id: engineId, environment: "REAL", symbol: "SOLBRL", quote_asset: "BRL" };
    const snapshot = { gain_rate: .055, normal_spacing_rate: .03, post_ath_spacing_rate: .03,
      regime: "NORMAL", ladder_anchor_price: 100, source_config_version: 1, slot_goal_adopted: true,
      entry_priority_policy: priorityPolicy };
    const run = { ...owner, id: runId, asset: "SOL", status: "ACTIVE", strategy_version: strategyVersion,
      slot_count: 25, gain_rate: .055, entry_spacing: .03, anchor_price: 100, config_version: 1,
      entry_regime: "NORMAL", config_snapshot: snapshot, previous_run_id: null, ath_transition_key: null,
      ath_period_key: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande", year: "numeric", month: "2-digit" }).format(new Date()),
      lease_owner: null, lease_until: null, last_error: null, created_at: now() };
    tables.robot_v1_live_runs.push(run);
    tables.robot_v1_live_preparations.push({ ...owner, id: uuid("5", index + 1), slot_count: 25,
      asset: "SOL", monthly_target: 2, live_enabled: true, kill_switch: false, slot_goal_policy: null,
      max_order_notional_brl: 100, max_total_exposure_brl: 2500 });
    tables.robot_v1_ath_profiles.push({ ...owner, id: uuid("6", index + 1), asset: "SOL", config_version: 1,
      regime: "NORMAL", gain_rate: .055, normal_spacing_rate: .03, post_ath_spacing_rate: .03,
      ath_price: 1000, ath_source: "OFFLINE_FIXTURE", ath_verified_at: now(), updated_at: now(),
      transition_key: null, transition_events: [], transition_observed_at: null,
      next_config_version: null, next_gain_rate: null, next_normal_spacing_rate: null, next_post_ath_spacing_rate: null });
    const slots = [], accounts = [], orders = [];
    for (let number = 1; number <= 25; number++) {
      const slotId = uuid("4", index * 25 + number), buy = clientId(runId, "SOL", number, 1, "BUY", 1, { ...engine, trading_engine_id: engineId }),
        sell = clientId(runId, "SOL", number, 1, "SELL", 1, { ...engine, trading_engine_id: engineId });
      slots.push({ ...owner, id: slotId, run_id: runId, slot_number: number, operation_sequence: 1,
        entry_state: "OPEN", entry_origin: "GRID", target_buy_price: 100, entry_reference_price: 100,
        position_quantity: 1, position_committed_brl: 100, missed_at: null, operational_rank: number, post_ath_group: number <= 15 ? "PRIMARY" : "RESERVE" });
      accounts.push({ ...owner, id: `account-${slotId}`, slot_number: number, balance_brl: 100, gain_count: 0 });
      for (const [side, client, status, price] of [["BUY", buy, "FILLED", 100], ["SELL", sell, "NEW", 105.5]]) {
        orders.push({ ...owner, id: `${side}-${slotId}`, run_id: runId, slot_id: slotId, slot_number: number,
          operation_sequence: 1, side, purpose: side === "BUY" ? "INITIAL" : "TP", status, revision: 1,
          client_order_id: client, exchange_order_id: String(index * 1000 + number * 2 + (side === "BUY" ? 0 : 1)),
          requested_quantity: 1, price, executed_quantity: side === "BUY" ? 1 : 0,
          cumulative_quote: side === "BUY" ? 100 : 0, fee_base: 0, fee_quote: 0,
          trades_reconciled: side === "BUY", submission_guarded_at: now(), config_snapshot: snapshot,
          reserved_notional_brl: side === "BUY" ? 100 : 0, created_at: now() });
      }
    }
    ledgers.set(runId, { slots, accounts, orders });
    tables.robot_v1_live_slots.push(...slots); tables.robot_v1_live_orders.push(...orders);
  }
  function scopeRun(scope) {
    const run = tables.robot_v1_live_runs.find(r => r.trading_engine_id === scope.trading_engine_id);
    if (!run || ["operator_id", "exchange_account_id", "symbol", "quote_asset"].some(k => run[k] !== scope[k])) throw Error("OFFLINE_SCOPE_MISMATCH");
    return run;
  }
  function query(table) {
    let kind = "read", values, singleton = false, selected = false, max = Infinity, start = 0, end = Infinity;
    const filters = [], equals = {}; let leaseAvailable = false;
    const execute = async () => {
      await io();
      const all = (tables[table] ?? []).filter(row => filters.every(test => test(row))), count = all.length;
      let rows = all.slice(start, Math.min(end + 1, start + max));
      if (kind === "update") {
        if (["trading_engines", "robot_v1_live_preparations"].includes(table) && Object.keys(values).every(k => k === "kill_switch"))
          stats.control_writes.push({ table, engine: equals.id ?? equals.trading_engine_id, values });
        else if (!["robot_v1_live_runs", "robot_v1_live_alerts"].includes(table)) throw Error(`OFFLINE_FINANCIAL_DB_WRITE_FORBIDDEN:${table}`);
        if (leaseAvailable) rows = rows.filter(r => r.lease_until === null || Date.parse(r.lease_until) < Date.now());
        for (const row of rows) Object.assign(row, clone(values)); stats.metadata_writes += rows.length;
      } else if (kind !== "read") {
        if (!["robot_v1_live_events", "robot_v1_live_alerts"].includes(table)) throw Error(`OFFLINE_FINANCIAL_DB_WRITE_FORBIDDEN:${table}`);
        const list = Array.isArray(values) ? values : [values]; tables[table] ??= [];
        rows = list.map(value => {
          const key = table === "robot_v1_live_events" ? "event_key" : "alert_key";
          const prior = tables[table].find(row => row.trading_engine_id === value.trading_engine_id && row[key] === value[key]);
          if (prior) return prior;
          const row = { ...clone(value), id: randomUUID(), observed_at: now() }; tables[table].push(row); return row;
        }); stats.metadata_writes += rows.length;
      } else stats.db_reads++;
      if (lostAuditAck && table === "robot_v1_live_events" && kind !== "read") {
        lostAuditAck = false;
        return { data: null, error: { code: "PGRST003", message: "OFFLINE_LOST_RESPONSE" }, count: null, status: 503 };
      }
      return { data: clone(singleton ? rows[0] ?? null : rows), count, error: null, status: 200 };
    };
    const chain = {
      select() { selected = true; return chain; }, eq(k, v) { equals[k] = v; filters.push(r => r[k] === v); return chain; },
      in(k, v) { filters.push(r => v.includes(r[k])); return chain; }, is(k, v) { filters.push(r => (r[k] ?? null) === v); return chain; },
      gt(k, v) { filters.push(r => r[k] > v); return chain; }, lt(k, v) { filters.push(r => r[k] < v); return chain; },
      or() { leaseAvailable = true; return chain; }, order() { return chain; }, abortSignal() { return chain; },
      limit(n) { max = n; return chain; }, range(a, b) { start = a; end = b; return chain; },
      update(v) { kind = "update"; values = v; return chain; }, insert(v) { kind = "insert"; values = v; return chain; },
      upsert(v) { kind = "upsert"; values = v; return chain; },
      single() { singleton = true; return chain; }, maybeSingle() { singleton = true; return chain; },
      then(yes, no) { return execute().then(yes, no); },
    }; return chain;
  }
  const client = { from: query, rpc(name, args) {
    const p = (async () => { await io(); stats.db_reads++;
      if (["read_live_ledger_snapshot_compact_v3", "read_live_ledger_snapshot_compact_v4"].includes(name)) {
        const run = tables.robot_v1_live_runs.find(r => r.id === args.p_run_id);
        if (!run || run.tenant_id !== args.p_tenant_id || run.trading_engine_id !== args.p_engine_id) throw Error("OFFLINE_RPC_SCOPE_MISMATCH");
        const ledger = clone(ledgers.get(run.id));
        const refs = new Map(), orderConfigs = [];
        const orders = ledger.orders.map(({ config_snapshot, ...order }) => {
          const config = config_snapshot ?? null, key = JSON.stringify(config);
          if (!refs.has(key)) { refs.set(key, orderConfigs.length); orderConfigs.push([config, null, null]); }
          return { ...order, config_snapshot_ref: refs.get(key) };
        });
        const dictionary = { order_configs: orderConfigs, price_sources: [], priority_assignments: [] };
        if (name === "read_live_ledger_snapshot_compact_v3")
          return { data: { slots: ledger.slots, accounts: ledger.accounts, orders, transport_version: 3, ...dictionary }, error: null, status: 200 };
        const known = args.p_known_dictionary_sha256 ?? null;
        if (known !== null && !/^[a-f0-9]{64}$/.test(known)) throw Error("OFFLINE_DICTIONARY_PROOF_INVALID");
        // Fixture-server checksum is opaque and authoritative only inside the
        // isolated test. PostgreSQL jsonb/hash parity has its own SQL tests.
        const dictionaryScope = { run_id: run.id, tenant_id: run.tenant_id, trading_engine_id: run.trading_engine_id };
        const dictionarySha256 = createHash("sha256").update(JSON.stringify({ transport_version: 4,
          dictionary_scope: dictionaryScope, ...dictionary })).digest("hex");
        const unchanged = known === dictionarySha256;
        stats[unchanged ? "dictionary_reuses" : "full_dictionary_reads"]++;
        dictionaryRequests.push(Object.freeze({ run_id: run.id, known, sha256: dictionarySha256, unchanged }));
        return { data: { slots: ledger.slots, accounts: ledger.accounts, orders, transport_version: 4,
          dictionary_sha256: dictionarySha256, dictionary_unchanged: unchanged,
          dictionary_scope: dictionaryScope,
          ...(unchanged ? {} : dictionary) }, error: null, status: 200 };
      }
      throw Error(`OFFLINE_UNIMPLEMENTED_RPC:${name}`);
    })(); return Object.assign(p, { abortSignal() { return this; } });
  } };
  const readOrder = (scope, cid, oid) => { const run = scopeRun(scope), order = ledgers.get(run.id).orders.find(o => o.client_order_id === cid && o.exchange_order_id === oid);
    if (!order) throw Error("OFFLINE_ORDER_OWNERSHIP_MISMATCH");
    return { orderId: order.exchange_order_id, clientOrderId: cid, symbol: run.symbol, side: order.side,
      status: order.status, executedQuantity: order.executed_quantity, cumulativeQuoteQuantity: order.cumulative_quote, price: order.price }; };
  return { scope, tables, ledgers, stats, dictionaryRequests, io, createClient() { stats.client_factory_calls++; return client; },
    async readLiveExecutorState(scope) { await io(); stats.state_reads++; const run = scopeRun(scope);
      return { ...clone(run), balances: [{ asset: "BRL", free: 10000, locked: 0, total: 10000 }, { asset: "BNB", free: 1, locked: 0, total: 1 }],
        filters: { symbol: run.symbol, baseAsset: "SOL", quoteAsset: "BRL", quantityStep: .001, minQuantity: .001, maxQuantity: 100000, minNotional: 10, priceTick: .1 },
        price: { symbol: run.symbol, price: 100, observedAt: now() }, bnb_quote_price: { symbol: "BNBBRL", price: 5000, observedAt: now() },
        bnb_brl_price: null, order_batch_observation_protocol: 1, supports_unfilled_buy_cancel: true,
        execution_caps: { engine: 2500, account: 10000, max_order: 100 }, observed_at: now(),
        open_orders: clone(ledgers.get(run.id).orders.filter(o => o.status === "NEW").map(o => ({ id: o.exchange_order_id,
          clientOrderId: o.client_order_id, symbol: run.symbol, side: o.side, status: "NEW", executedQuantity: 0, originalQuantity: 1, price: o.price }))) };
    },
    async readLiveExecutorOrder(scope, cid, oid) { await io(); stats.order_reads++; return { order: readOrder(scope, cid, oid) }; },
    async readLiveExecutorOrderBatch(scope, input) { await io(); stats.batch_reads++;
      return Object.freeze({ scope_key: JSON.stringify([scope.operator_id, scope.exchange_account_id, scope.trading_engine_id,
        "REAL", scope.symbol, scope.quote_asset, scope.id ?? null]), observations: Object.freeze(input.map(item => Object.freeze({ ...item,
          order: Object.freeze(readOrder(scope, item.clientOrderId, item.orderId)), observed_at: now() }))) }); },
    async readLiveExecutorTrades() { throw Error("OFFLINE_UNEXPECTED_TRADE_READ"); },
    async readLiveExecutorOrderObservation() { throw Error("OFFLINE_UNEXPECTED_LARGE_ENGINE_READ"); },
    async readLiveExecutorHealth() { throw Error("OFFLINE_UNEXPECTED_HEALTH_READ"); },
    async readHealthStatus(scope) { await io(); scopeRun(scope);
      return { gate: "LIVE_EXECUTOR_ACTIVE", ip: "203.0.113.1", health: { healthy: true,
        account_order_budget_enforced: true, order_batch_observation_protocol: 1 } }; },
    async fetch(input) { stats.market_reads++; const url = new URL(String(input));
      if (url.hostname === "data-api.binance.vision" && url.pathname === "/api/v3/ticker/price")
        return Response.json({ symbol: "SOLBRL", price: "100" });
      throw Error("OFFLINE_NETWORK_FORBIDDEN"); },
  };
}
