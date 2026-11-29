import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { readLiveBnbFeeAlerts } from "./live-bnb-fee-alert-read.ts";
import { liveBnbFeeBalanceCheck } from "./live-bnb-fee-balance.ts";
import { LiveReadUnavailable } from "./live-read-error.ts";

const source = readFileSync(new URL("./robot-v1-live-server.ts", import.meta.url), "utf8");
const run = { id: "run-a", trading_engine_id: "engine-a", exchange_account_id: "account-a", quote_asset: "BRL" };
const readKey = `LIVE_RUN:${run.id}:BNB_FEE_READ`, alertKey = `LIVE_RUN:${run.id}:BNB_FEE_BALANCE`;
type Row = { alert_key: string; code: string; resolved_at: string | null;
  trading_engine_id: string; exchange_account_id: string };
const fixedTime = "2026-11-29T12:00:00.000Z";

/** Compile the actual production function, substituting all I/O. No import of
 * the server, executor transport or credentials can occur in this harness. */
function isolated(name: string, dependencies: Record<string, unknown>, text = source) {
  const ast = ts.createSourceFile("runtime.ts", text, ts.ScriptTarget.Latest, true);
  const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(fn, `Missing production function ${name}`);
  const js = ts.transpileModule(fn.getText(ast), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), `${js}; return ${name};`)(...Object.values(dependencies));
}

function client(rows: Row[], error: unknown = null) {
  const calls = { reads: 0, writes: [] as Array<{ kind: string; value: unknown; filters: unknown }> };
  return { calls, from(table: string) {
    assert.equal(table, "robot_v1_live_alerts");
    const filters: Record<string, unknown> = {};
    let keys: string[] | undefined, limit = Infinity, kind = "read", value: unknown;
    const reply = () => {
      if (kind !== "read") { calls.writes.push({ kind, value, filters: { ...filters } }); return { data: null, error }; }
      calls.reads++;
      return { data: rows.filter(row => Object.entries(filters).every(([key, val]) => row[key as keyof Row] === val)
        && (!keys || keys.includes(row.alert_key))).slice(0, limit), error };
    };
    const chain = { select: () => chain,
      eq: (key: string, val: unknown) => { filters[key] = val; return chain; },
      is: (key: string, val: unknown) => { filters[key] = val; return chain; },
      in: (key: string, val: string[]) => { assert.equal(key, "alert_key"); keys = val; return chain; },
      limit: (val: number) => { limit = val; return chain; },
      update: (val: unknown) => { kind = "update"; value = val; return chain; },
      upsert: (val: unknown) => { kind = "upsert"; value = val; return chain; },
      maybeSingle: async () => { const r = reply(); return { data: r.data?.[0] ?? null,
        error: r.error || (r.data && r.data.length > 1 ? { code: "PGRST116" } : null) }; },
      then: (fulfilled: (value: unknown) => unknown, rejected?: (error: unknown) => unknown) =>
        Promise.resolve(reply()).then(fulfilled, rejected) };
    return chain;
  } };
}

// Frozen pre-change query plan from a5e0752. Used only as an offline oracle;
// normalize the result shape so the actual production decision/write body runs.
async function twoReadBaseline(service: ReturnType<typeof client>, scope: typeof run) {
  const checkpoint = await service.from("robot_v1_live_alerts").select()
    .eq("trading_engine_id", scope.trading_engine_id).eq("exchange_account_id", scope.exchange_account_id)
    .eq("alert_key", readKey).is("resolved_at", null).maybeSingle();
  if (checkpoint.error) throw new Error("COINOPS_LIVE_BNB_FEE_BALANCE_ALERT_UNAVAILABLE");
  const prior = await service.from("robot_v1_live_alerts").select()
    .eq("trading_engine_id", scope.trading_engine_id).eq("exchange_account_id", scope.exchange_account_id)
    .eq("alert_key", alertKey).maybeSingle();
  if (prior.error) throw new Error("COINOPS_LIVE_BNB_FEE_BALANCE_ALERT_UNAVAILABLE");
  return { readKey, alertKey, readCheckpoint: checkpoint.data, prior: prior.data };
}

const row = (key: string, resolved: string | null): Row => ({ ...run, alert_key: key,
  code: key === readKey ? "COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE" : "COINOPS_LIVE_BNB_FEE_RESERVE_MISSING",
  resolved_at: resolved });

test("BNB entry gate: same decisions and writes, two fresh GETs become one, no cross-engine/account rows", async () => {
  let scenarios = 0, beforeReads = 0, afterReads = 0;
  for (const checkpoint of [undefined, null, fixedTime]) for (const prior of [undefined, null, fixedTime])
    for (const free of [0, 0.00001, 0.001]) {
      const rows = [...(checkpoint === undefined ? [] : [row(readKey, checkpoint)]),
        ...(prior === undefined ? [] : [row(alertKey, prior)]),
        { ...row(alertKey, null), trading_engine_id: "other-engine" },
        { ...row(readKey, null), exchange_account_id: "other-account" }];
      const state = { observed_at: fixedTime, balances: [{ asset: "BNB", free }],
        bnb_quote_price: { symbol: "BNBBRL", price: 3000, observedAt: fixedTime } };
      const outcomes = [];
      for (const read of [twoReadBaseline, readLiveBnbFeeAlerts]) {
        const service = client(rows), events: unknown[] = [];
        const check = isolated("holdEntryForBnbFeeBalance", { readLiveBnbFeeAlerts: read,
          liveBnbFeeBalanceCheck: (s: typeof state, quote: string) => liveBnbFeeBalanceCheck(s, quote, Date.parse(fixedTime)),
          LiveReadUnavailable, event: async (...args: unknown[]) => { events.push(args.slice(2)); },
          owned: () => ({}), Date: class extends Date { constructor() { super(fixedTime); } } });
        const result = await check(service, run, { id: "slot-a", slot_number: 1, operation_sequence: 3 }, state);
        outcomes.push({ result, events, writes: service.calls.writes });
        if (read === twoReadBaseline) beforeReads += service.calls.reads; else afterReads += service.calls.reads;
      }
      assert.deepEqual(outcomes[1], outcomes[0]); scenarios++;
    }
  assert.equal(scenarios, 27); assert.equal(beforeReads, 54); assert.equal(afterReads, 27);
});

test("alert reads are fresh per invocation and fail closed on provider, duplicate or unexpected-key errors", async () => {
  const rows = [row(alertKey, null)], service = client(rows);
  assert.equal((await readLiveBnbFeeAlerts(service as never, run)).prior?.resolved_at, null);
  rows[0].resolved_at = fixedTime;
  assert.equal((await readLiveBnbFeeAlerts(service as never, run)).prior?.resolved_at, fixedTime);
  assert.equal(service.calls.reads, 2);
  for (const bad of [client([], { code: "42501" }), client([row(alertKey, null), row(alertKey, null)])])
    await assert.rejects(readLiveBnbFeeAlerts(bad as never, run), /ALERT_UNAVAILABLE/);
  const unexpected = { from: () => ({ select() { return this; }, eq() { return this; }, in() { return this; },
    limit: async () => ({ data: [row("foreign-key", null)], error: null }) }) };
  await assert.rejects(readLiveBnbFeeAlerts(unexpected as never, run), /ALERT_UNAVAILABLE/);
});

test("malformed/stale BNB observation preserves the read hold before any alert lookup", async () => {
  const service = client([]), holds: unknown[] = [];
  const check = isolated("holdEntryForBnbFeeBalance", { readLiveBnbFeeAlerts,
    liveBnbFeeBalanceCheck: () => { throw new LiveReadUnavailable("COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE", "snapshot/bnb_fee", 1); },
    LiveReadUnavailable, liveFailureEvidence: () => ({ root: "fixture" }),
    holdTransientExecutorRead: async (...args: unknown[]) => { holds.push(args.slice(2)); } });
  assert.equal(await check(service, run, {}, {}), "BNB_FEE_READ_HOLD");
  assert.equal(service.calls.reads, 0); assert.equal(holds.length, 1);
});

test("a failed combined diagnostic read cannot produce a financial decision or diagnostic write", async () => {
  const service = client([], { code: "42501" }), events: unknown[] = [];
  const check = isolated("holdEntryForBnbFeeBalance", { readLiveBnbFeeAlerts,
    liveBnbFeeBalanceCheck: () => ({ sufficient: true }),
    event: async (...args: unknown[]) => { events.push(args); } });
  await assert.rejects(check(service, run, {}, {}), /ALERT_UNAVAILABLE/);
  assert.equal(service.calls.reads, 1); assert.deepEqual(service.calls.writes, []); assert.deepEqual(events, []);
});

test("capital audit confirmation uses a local index with the same first-order match and no extra ledger read", async (context) => {
  const planned = Array.from({ length: 200 }, (_, index) => ({ event_type: "NEXT_BUY_CAPITAL_REFRESH_PLANNED",
    slot_number: index + 1, details: { refresh_key: `key-${index}`, old_client_order_id: `old-${index}`,
      new_client_order_id: `new-${index}`, new_quantity: 2, price: 50 } }));
  const events = [...planned, { ...planned[0], event_type: "NEXT_BUY_CAPITAL_REFRESH_CONFIRMED" }];
  let propertyReads = 0;
  const order = (id: string, status: string, slot: number) => ({ get client_order_id() { propertyReads++; return id; },
    status, slot_id: `slot-${slot}`, operation_sequence: 1, side: "BUY", purpose: "ENTRY", executed_quantity: 0,
    trades_reconciled: true, exchange_order_id: id, requested_quantity: 2, price: 50 });
  const orders = [...Array.from({ length: 2000 }, (_, i) => order(`history-${i}`, "FILLED", i)),
    ...planned.flatMap((_, i) => [order(`old-${i}`, "CANCELED", i), order(`new-${i}`, "NEW", i)]),
    order("new-1", "REJECTED", 999)];
  // Missing, unreconciled, partial-filled old and mismatched quantity cannot be confirmed.
  orders[2006].executed_quantity = 0.25; orders[2008].trades_reconciled = false;
  orders[2011].requested_quantity = 3; orders[2013].status = "REJECTED";
  events.push({ ...planned[1], details: { ...planned[1].details, refresh_key: "missing", new_client_order_id: "absent" } });
  const baseline = source.replace(/  let ordersByClientId: Map<string, Order> \| undefined;\n/, "")
    .replace(/    \/\/ Build only for unconfirmed plans\.[\s\S]*?    }\n/, "")
    .replace(/const old = d\.old_client_order_id === undefined[^;]+;/, "const old = ledger.orders.find((o) => o.client_order_id === d.old_client_order_id);")
    .replace(/const next = d\.new_client_order_id === undefined[^;]+;/, "const next = ledger.orders.find((o) => o.client_order_id === d.new_client_order_id);");
  const outcomes = [], counts = [];
  for (const text of [baseline, source]) {
    propertyReads = 0; let reads = 0; const writes: unknown[] = [];
    const confirm = isolated("confirmCapitalRefreshes", { readCapitalRefreshEvents: async () => { reads++; return events; },
      amount: Number, event: async (...args: unknown[]) => { writes.push(args.slice(2)); },
      Date: class extends Date { constructor() { super(fixedTime); } } }, text);
    await confirm({}, run, { orders });
    assert.equal(reads, 1); outcomes.push(writes); counts.push(propertyReads);
  }
  assert.deepEqual(outcomes[1], outcomes[0]);
  assert.equal(outcomes[1].length, 195);
  assert.ok(counts[0] > 800_000); assert.equal(counts[1], orders.length * 2 - 1);
  context.diagnostic(`Fixture: ${orders.length} orders, ${events.length} events; client-ID observations ${counts[0]} -> ${counts[1]}; 195 identical audit writes.`);
});

test("no order-history index is allocated for empty or fully confirmed capital audit history", async () => {
  for (const rows of [[], [{ event_type: "NEXT_BUY_CAPITAL_REFRESH_CONFIRMED", details: { refresh_key: "key" } },
    { event_type: "NEXT_BUY_CAPITAL_REFRESH_PLANNED", details: { refresh_key: "key" } }]]) {
    let scans = 0;
    const confirm = isolated("confirmCapitalRefreshes", { readCapitalRefreshEvents: async () => rows });
    await confirm({}, run, { get orders() { scans++; throw new Error("Unexpected history scan"); } });
    assert.equal(scans, 0);
  }
});
