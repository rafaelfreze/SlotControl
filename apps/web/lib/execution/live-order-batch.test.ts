import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { readLiveExecutorOrderBatch, liveOrderBatchScope, type LiveOrder } from "./live-executor-transport.ts";
import { LiveReadUnavailable } from "./live-read-error.ts";
import { batchResidentOrderCandidate, unchangedUnfilledResidentOrder } from "./live-reconciliation-shortcut.ts";
import { configuredEngineSlotCount } from "./engine-slot-topology.ts";

const engine = { operator_id: "operator-a", exchange_account_id: "account-a", trading_engine_id: "engine-a",
  symbol: "SOLUSDT", quote_asset: "USDT", slot_count: 25 };
const target = { shardId: "executor-02", ip: "203.0.113.2", base: "https://203.0.113.2", secret: "f".repeat(32) };
const orders = [{ clientOrderId: "own-1", orderId: "101" }, { clientOrderId: "own-2", orderId: "102" }];
const order = (index: number): LiveOrder => ({ ...orders[index], symbol: engine.symbol, side: "SELL",
  status: "NEW", executedQuantity: 0, cumulativeQuoteQuantity: 0, price: 100 });
const response = () => ({ ...engine, environment: "REAL", executor_shard_id: target.shardId,
  order_batch_observation_protocol: 1, observations: orders.map((item, index) => ({ ...item,
    order: order(index), observed_at: new Date().toISOString() })) });
const read = (payload: unknown) => readLiveExecutorOrderBatch(engine, orders,
  (async () => Response.json(payload)) as typeof fetch, async () => target);

test("batch uses one signed scoped no-store request and returns immutable invocation facts", async () => {
  let calls = 0;
  const result = await readLiveExecutorOrderBatch(engine, orders, (async (input: unknown, init?: RequestInit) => {
    calls++; assert.equal(new URL(String(input)).pathname, "/v1/query-orders");
    assert.equal(init?.method, "POST"); assert.equal(init?.cache, "no-store");
    const body = JSON.parse(String(init?.body)); assert.equal(body.trading_engine_id, engine.trading_engine_id);
    assert.equal(body.executor_shard_id, target.shardId); assert.deepEqual(body.orders, orders);
    assert.match(new Headers(init?.headers).get("x-coinops-signature")!, /^[a-f0-9]{64}$/);
    return Response.json(response());
  }) as typeof fetch, async () => target);
  assert.equal(calls, 1); assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.observations), true); assert.equal(Object.isFrozen(result.observations[0].order), true);
  assert.notEqual(result.scope_key, JSON.stringify([engine.operator_id, engine.exchange_account_id, "engine-b", "REAL", engine.symbol, engine.quote_asset]));
});

test("partial, duplicate, foreign and malformed observations are rejected, never consumed", async () => {
  for (const change of [
    (r: ReturnType<typeof response>) => { r.observations.pop(); },
    (r: ReturnType<typeof response>) => { r.observations[1] = r.observations[0]; },
    (r: ReturnType<typeof response>) => { r.observations[1].order.symbol = "SOLBRL"; },
    (r: ReturnType<typeof response>) => { r.observations[1].order.clientOrderId = "foreign"; },
    (r: ReturnType<typeof response>) => { r.observations[1].order.executedQuantity = -1; },
    (r: ReturnType<typeof response>) => { r.observations[1].order.status = "UNKNOWN"; },
    (r: ReturnType<typeof response>) => { r.observations[1].observed_at = "invalid"; },
    (r: ReturnType<typeof response>) => { r.order_batch_observation_protocol = 2; },
  ]) { const r = response(); change(r); await assert.rejects(read(r), /ORDER_BATCH_RESPONSE_INVALID/); }
  for (const patch of [{ trading_engine_id: "engine-b" }, { exchange_account_id: "account-b" },
    { executor_shard_id: "executor-01" }, { environment: "TESTNET" }])
    await assert.rejects(read({ ...response(), ...patch }), /RESPONSE_(?:SCOPE|SHARD)_MISMATCH/);
});

test("timeout, 429 and 503 defer the entire batch without replaying a successful prefix", async () => {
  for (const code of ["EXECUTOR_BINANCE_RATE_LIMITED", "EXECUTOR_ORDER_QUERY_FAILED", "EXECUTOR_ORDER_BATCH_INCOMPLETE", "timeout"]) {
    let calls = 0;
    await assert.rejects(readLiveExecutorOrderBatch(engine, orders, (async () => {
      calls++; if (code === "timeout") throw new DOMException("fixture", "TimeoutError");
      return Response.json({ error: code }, { status: 503 });
    }) as typeof fetch, async () => target), (error: unknown) => {
      assert.ok(error instanceof LiveReadUnavailable); assert.equal(error.attempts, 1);
      assert.equal(error.path, "/v1/query-orders"); return true;
    }); assert.equal(calls, 1);
  }
});

test("claims, fills and nonexact ACKs cannot enter the resident optimization", () => {
  const ledger = { status: "NEW", side: "SELL" as const, purpose: "TP", client_order_id: "own-1",
    exchange_order_id: "101", submission_guarded_at: new Date().toISOString(), price: 100,
    executed_quantity: 0, cumulative_quote: 0 };
  assert.equal(batchResidentOrderCandidate(ledger), true);
  for (const patch of [{ status: "PREPARED" }, { status: "PARTIALLY_FILLED" }, { status: "FILLED" },
    { exchange_order_id: null }, { exchange_order_id: "invalid" }, { submission_guarded_at: null },
    { executed_quantity: .1 }, { cumulative_quote: 10 }])
    assert.equal(batchResidentOrderCandidate({ ...ledger, ...patch }), false);
});

const source = ts.createSourceFile("live.ts", readFileSync(new URL("./robot-v1-live-server.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function runtimeFunction(name: string, dependencies: Record<string, unknown>) {
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(fn);
  const js = ts.transpileModule(fn.getText(source), { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), `${js}; return ${name};`)(...Object.values(dependencies));
}
const ledgerOrder = (index: number) => ({ id: `ledger-${index}`, status: "NEW", side: "SELL", purpose: "TP",
  client_order_id: orders[index].clientOrderId, exchange_order_id: orders[index].orderId,
  submission_guarded_at: new Date().toISOString(), price: 100, executed_quantity: 0, cumulative_quote: 0 });

test("the actual reconciliation skips only fresh exact unchanged orders; fills and later calls retain fresh reads", async () => {
  const batch = await read(response()); let freshReads = 0;
  const reconcile = runtimeFunction("reconcileOrder", { liveOrderBatchScope, unchangedUnfilledResidentOrder,
    LIVE_TERMINAL_ORDER_STATUSES: new Set(["FILLED", "CANCELED"]), configuredEngineSlotCount,
    readLiveExecutorOrder: async () => { freshReads++; return { order: order(0) }; } });
  const stored = ledgerOrder(0);
  await reconcile({}, engine, stored, undefined, batch); assert.equal(freshReads, 0);
  await reconcile({}, engine, stored); assert.equal(freshReads, 1, "no context reaches later mutation/protection calls");
  for (const patch of [
    { observed_at: new Date(Date.now() - 31_000).toISOString() },
    { observed_at: new Date(Date.now() + 6_000).toISOString() },
    { order: null },
    { order: { ...order(0), status: "FILLED", executedQuantity: .1, cumulativeQuoteQuantity: 10 } },
    { order: { ...order(0), status: "PARTIALLY_FILLED", executedQuantity: .05, cumulativeQuoteQuantity: 5 } },
    { order: { ...order(0), price: 99 } },
  ]) await reconcile({}, engine, stored, undefined, { ...batch,
    observations: [{ ...batch.observations[0], ...patch }] });
  assert.equal(freshReads, 7);
  await assert.rejects(reconcile({}, { ...engine, trading_engine_id: "engine-b" }, stored, undefined, batch), /ORDER_BATCH_SCOPE_MISMATCH/);
  await assert.rejects(reconcile({}, { ...engine, id: "different-run" }, stored, undefined, batch), /ORDER_BATCH_SCOPE_MISMATCH/);
  assert.equal(freshReads, 7, "foreign sibling observations never fall back or authorize writes");
});

test("the actual normal phase gates on runtime protocol; 25-slot siblings batch independently, 50/100 keep their protocol", async () => {
  const scopes: string[] = [];
  const observe = runtimeFunction("observeResidentOrderBatch", { configuredEngineSlotCount, batchResidentOrderCandidate,
    readLiveExecutorOrderBatch: async (scope: typeof engine, input: typeof orders) => {
      scopes.push(scope.trading_engine_id); assert.deepEqual(input, orders); return "batch";
    } });
  for (let i = 0; i < 18; i++) assert.equal(await observe({ ...engine, trading_engine_id: `engine-${i}` },
    [ledgerOrder(0), ledgerOrder(1)], { order_batch_observation_protocol: 1 }), "batch");
  assert.equal(new Set(scopes).size, 18);
  for (const state of [{}, { order_batch_observation_protocol: 2 }])
    assert.equal(await observe(engine, [ledgerOrder(0), ledgerOrder(1)], state), undefined);
  for (const slot_count of [50, 100]) assert.equal(await observe({ ...engine, slot_count },
    [ledgerOrder(0), ledgerOrder(1)], { order_batch_observation_protocol: 1 }), undefined);
  assert.equal(await observe(engine, [ledgerOrder(0)], { order_batch_observation_protocol: 1 }), undefined);
  assert.equal(scopes.length, 18, "no unsupported-runtime or topology request is emitted");
});
