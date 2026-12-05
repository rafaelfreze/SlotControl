import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BinanceLiveTransport } from "../src/binance-live.mjs";
import { createExecutorHandler } from "../src/server.mjs";
import { requestSignature, sha256 } from "../src/security.mjs";
import { liveClientOrderId } from "../../web/lib/execution/robot-v1-live-cycle.ts";
import { ACCOUNT_B, credentialEnvironment, engineFixture, intentContext, registryFixture } from "./registry-fixture.mjs";

const NOW = Date.parse("2026-12-05T16:00:00Z"), SECRET = "fixture-batch-secret-never-production";
const engine = { ...engineFixture("SOLBRL", ACCOUNT_B, 20, false), slot_count: 25, executor_shard_id: "executor-02" };
const order = (scope, slot) => ({ clientOrderId: liveClientOrderId("20000000-0000-4000-8000-000000000001",
  "SOL", slot, 1, "SELL", 1, { ...scope, legacy_compatible: false }), orderId: String(1000 + slot) });
const orders = Array.from({ length: 25 }, (_, index) => order(engine, index + 1));
function fixture(failure = null) {
  const calls = []; let active = 0, peak = 0, time = NOW;
  const fetcher = async (input, init = {}) => {
    const url = new URL(input); calls.push(url.pathname);
    assert.equal(init.method ?? "GET", "GET", "batch can never write to Binance");
    if (url.pathname === "/api/v3/time") return Response.json({ serverTime: NOW });
    assert.equal(url.pathname, "/api/v3/order");
    active++; peak = Math.max(peak, active);
    try {
      await Promise.resolve();
      const index = orders.findIndex(item => item.orderId === url.searchParams.get("orderId"));
      assert.notEqual(index, -1);
      if (index === 1 && failure === "timeout") throw new DOMException("fixture timeout", "TimeoutError");
      if (index === 1 && failure === "429") return Response.json({ code: -1003 }, { status: 429 });
      if (index === 1 && failure === "503") return Response.json({}, { status: 503 });
      if (failure === "deadline") time += 10_000;
      if (index === 1 && failure === "missing") return Response.json({ code: -2013 }, { status: 400 });
      return Response.json({ symbol: "SOLBRL", ...orders[index], side: "SELL",
        status: index === 1 && failure === "filled" ? "FILLED" : "NEW",
        executedQty: index === 1 && failure === "filled" ? ".03" : "0",
        cummulativeQuoteQty: index === 1 && failure === "filled" ? "15" : "0", price: "500" });
    } finally { active--; }
  };
  return { calls, fetcher, peak: () => peak, now: () => time, recover: () => { failure = null; }, transport: () => new BinanceLiveTransport({
    engine, apiKey: "fixture", apiSecret: "fixture", fetcher, now: () => time }) };
}

test("25 exact engine orders share only clock context and preserve one serial GET per order", async () => {
  const f = fixture(), result = await f.transport().queryOwnedOrderBatch("SOLBRL", orders);
  assert.equal(result.order_batch_observation_protocol, 1);
  assert.equal(result.observations.length, 25); assert.equal(f.peak(), 1);
  assert.equal(f.calls.filter(path => path === "/api/v3/time").length, 1);
  assert.equal(f.calls.filter(path => path === "/api/v3/order").length, 25);
  assert.deepEqual(result.observations.map(item => item.orderId), orders.map(item => item.orderId));
  await f.transport().queryOwnedOrderBatch("SOLBRL", orders);
  assert.equal(f.calls.length, 52, "a new request always reads Binance again");
});

test("duplicate, oversized, foreign account/engine/symbol requests fail before any I/O", async () => {
  for (const input of [[], [...orders, order(engine, 1)], [orders[0], orders[0]],
    [orders[0], { ...orders[1], orderId: orders[0].orderId }],
    [orders[0], order({ ...engine, trading_engine_id: engineFixture("SOLBRL", ACCOUNT_B, 21, false).trading_engine_id }, 2)],
    [order({ ...engine, exchange_account_id: "00000000-0000-4000-8000-000000000099" }, 1)],
    [{ ...orders[0], orderId: "not-id" }]]) {
    const f = fixture(); await assert.rejects(f.transport().queryOwnedOrderBatch("SOLBRL", input));
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(); await assert.rejects(f.transport().queryOwnedOrderBatch("BTCBRL", orders));
  assert.equal(f.calls.length, 0);
});

for (const [failure, code] of [["429", "EXECUTOR_BINANCE_RATE_LIMITED"], ["503", "EXECUTOR_ORDER_QUERY_FAILED"],
  ["timeout", "EXECUTOR_BINANCE_RESULT_UNKNOWN"], ["deadline", "EXECUTOR_ORDER_BATCH_INCOMPLETE"]])
  test(`batch ${failure} stops before later orders and never returns a usable prefix`, async () => {
    const f = fixture(failure);
    await assert.rejects(f.transport().queryOwnedOrderBatch("SOLBRL", orders), new RegExp(code));
    assert.equal(f.calls.filter(path => path === "/api/v3/order").length, 2);
  });

test("missing and concurrent fills stay explicit order facts, without invented trades", async () => {
  for (const failure of ["missing", "filled"]) {
    const f = fixture(failure), result = await f.transport().queryOwnedOrderBatch("SOLBRL", orders.slice(0, 2));
    assert.equal(result.observations[1].order?.status ?? null, failure === "missing" ? null : "FILLED");
    assert.equal(Object.hasOwn(result.observations[1], "trades"), false);
  }
});

test("signed endpoint validates shard and engine, and returns no partial batch on 429", async () => {
  const f = fixture("429"), directory = await mkdtemp(join(tmpdir(), "coinops-order-batch-"));
  const handler = createExecutorHandler({ secret: SECRET,
    registry: { ...registryFixture([engine]), executor_shard_id: "executor-02" }, credentialEnvironment,
    stateDirectory: directory, shardId: "executor-02", now: f.now,
    tradingEnabled: false, killSwitch: true, fetcher: f.fetcher, logger: () => {} });
  const send = async (patch = {}) => {
    const path = "/v1/query-orders", key = `READ:${randomUUID()}`, nonce = randomUUID().replaceAll("-", "");
    const body = JSON.stringify({ ...intentContext(engine, key), executor_shard_id: "executor-02", orders, ...patch });
    const request = Object.assign(Readable.from([Buffer.from(body)]), { method: "POST", url: path,
      headers: { "content-type": "application/json", "x-coinops-timestamp": String(NOW), "x-coinops-nonce": nonce,
        "x-coinops-body-sha256": sha256(body), "x-coinops-idempotency-key": key,
        "x-coinops-signature": requestSignature(SECRET, "POST", path, NOW, nonce, body) } });
    const result = {}; await handler(request, { writeHead: status => { result.status = status; },
      end: value => { result.body = JSON.parse(value); } }); return result;
  };
  try {
    for (const patch of [{ executor_shard_id: "executor-01" }, { trading_engine_id: engineFixture().trading_engine_id },
      { exchange_account_id: "00000000-0000-4000-8000-000000000099" }]) assert.equal((await send(patch)).status, 403);
    assert.equal(f.calls.length, 0);
    const result = await send();
    assert.equal(result.status, 503); assert.equal(result.body.error, "EXECUTOR_BINANCE_RATE_LIMITED");
    assert.equal(Object.hasOwn(result.body, "observations"), false);
    f.recover();
    const recovered = await send();
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.order_batch_observation_protocol, 1);
    assert.equal(recovered.body.observations.length, 25);
    assert.equal(recovered.body.trading_engine_id, engine.trading_engine_id);
    assert.equal(recovered.body.executor_shard_id, "executor-02");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
