import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { shardedEngineMap } from "../../apps/web/lib/execution/sharded-engine-map.ts";
import { createFullAdvanceFixture, offlineId } from "./variable-engine-full-advance-fixture.mjs";

const engineCount = Number(process.env.COINOPS_OFFLINE_ENGINE_COUNT ?? 8);
assert.ok([8, 10].includes(engineCount));
const activeStatuses = ["NEW", "PARTIALLY_FILLED"];
const transient = new Set(["COINOPS_LIVE_RECONCILIATION_PROGRESS", "COINOPS_ACCOUNT_ORDER_BUDGET_UNKNOWN",
  "COINOPS_LIVE_TRANSIENT_EXECUTOR_READ"]);

async function verifyFinal(fixture, engine, expectedGains) {
  const { service } = fixture;
  const [run] = await service.query(`select id, last_error from coinops.robot_v1_live_runs
    where trading_engine_id=$1 and status='ACTIVE'`, [engine]);
  assert.ok(run);
  assert.equal(run.last_error, null);
  const slots = await service.query(`select s.slot_number, s.position_quantity,
      coalesce(sum(o.requested_quantity-o.executed_quantity),0) as covered
    from coinops.robot_v1_live_slots s left join coinops.robot_v1_live_orders o
      on o.slot_id=s.id and o.operation_sequence=s.operation_sequence and o.trading_engine_id=s.trading_engine_id
      and o.side='SELL' and o.status in ('NEW','PARTIALLY_FILLED')
    where s.run_id=$1 group by s.id,s.slot_number,s.position_quantity order by s.slot_number`, [run.id]);
  assert.deepEqual(slots.map(row => row.slot_number), Array.from({ length: 25 }, (_, i) => i + 1));
  for (const slot of slots) {
    const residual = Number(slot.position_quantity) - Number(slot.covered);
    assert.ok(residual >= -1e-12 && residual < .001 + 1e-12, `Uncovered slot ${slot.slot_number}: ${residual}`);
  }
  const orders = await service.query(`select side,status,client_order_id,exchange_order_id from coinops.robot_v1_live_orders
    where run_id=$1 and trading_engine_id=$2 and status in ('PREPARED','NEW','PARTIALLY_FILLED')`, [run.id, engine]);
  assert.equal(orders.filter(row => row.side === "BUY").length, 1);
  for (const order of orders) {
    assert.ok(activeStatuses.includes(order.status));
    const exchange = fixture.exchange.get(order.exchange_order_id);
    assert.equal(exchange?.clientOrderId, order.client_order_id);
    assert.equal(exchange?.status, order.status);
  }
  const [gain] = await service.query(`select count(*)::int n, count(distinct source_id)::int sources
    from coinops.robot_v1_monthly_slot_gains where trading_engine_id=$1`, [engine]);
  assert.equal(gain.n, expectedGains);
  assert.equal(gain.sources, expectedGains);
  return run.id;
}

test(`canonical financial load: ${engineCount} engines share account and observe concentrated SELL fills`, { timeout: 300_000 }, async t => {
  const fixture = await createFullAdvanceFixture({ slotCount: 25, slotCapital: 11, fillCount: 25,
    httpDelayMs: i => [1, 2, 4, 7, 12][i % 5], sqlDelayMs: i => [0, 1, 3, 5][i % 4], globalOrderLimit: 1000 });
  t.after(() => fixture.close());
  const engines = [{ engineId: offlineId(4), runId: fixture.run.id, expectedGains: 25 }];
  for (let i = 1; i < engineCount; i++) {
    const last = i === engineCount - 1;
    engines.push({ ...await fixture.addSibling(i, { fillCount: last ? 24 : 25 }), expectedGains: last ? 24 : 25 });
  }
  const partial = engines.at(-1);
  const [partialOrder] = await fixture.service.query(`select exchange_order_id,client_order_id from coinops.robot_v1_live_orders
    where run_id=$1 and slot_number=25 and side='SELL'`, [partial.runId]);
  const livePartial = fixture.exchange.get(partialOrder.exchange_order_id);
  Object.assign(livePartial, { status: "PARTIALLY_FILLED", executedQty: ".001", cummulativeQuoteQty: ".515",
    trades: [{ id: livePartial.orderId, orderId: livePartial.orderId, qty: ".001", quoteQty: ".515",
      commission: "0", commissionAsset: "BNB", isBuyer: false, time: Date.now() }] });
  fixture.faultOrderReads(partialOrder.exchange_order_id, [503, 429]);
  const baseline = fixture.beginMeasurement(), at = performance.now(), cpu = process.cpuUsage(), passes = [];
  let pending = engines, peakActive = 0, active = 0;
  for (let pass = 0; pending.length && pass < 8; pass++) {
    const start = performance.now();
    const outcomes = await shardedEngineMap(pending, () => "executor-03", 4, async engine => {
      peakActive = Math.max(peakActive, ++active);
      try { return { result: await fixture.advance(engine.runId) }; }
      catch (error) { return { error }; }
      finally { active--; }
    }, pass);
    const failed = outcomes.find(outcome => outcome.error);
    if (failed) throw failed.error;
    const results = outcomes.map(outcome => outcome.result);
    passes.push({ elapsed_ms: performance.now() - start, results: results.map(({ status, code }) => ({ status, code })) });
    pending = pending.flatMap((engine, i) => {
      const result = results[i];
      if (result.status === "OK") return [];
      assert.ok(result.status === "RETRY" && transient.has(result.code), JSON.stringify(result));
      return [{ ...engine, runId: result.continuation.at(-1).runId }];
    });
    if (pending.length && results.some(result => result.code === "COINOPS_ACCOUNT_ORDER_BUDGET_UNKNOWN")) await delay(6000);
  }
  const workload = fixture.report(baseline);
  const usage = process.cpuUsage(cpu);
  console.log(JSON.stringify({ workload: "CANONICAL_PGLITE_BINANCE_SIMULATED", mode: "concentrated_sell_partial_503_429",
    engines: engineCount, slots: engineCount * 25, expected_gains: engineCount * 25 - 1, peak_active_workers: peakActive,
    duration_ms: performance.now() - at, cpu_ms: (usage.user + usage.system) / 1000,
    process_max_rss_kib: process.resourceUsage().maxRSS, passes, pending_engines: pending.length,
    private_request_weight: workload.privateWeight, public_request_weight: workload.publicWeight,
    rolling_private_weight_60s: workload.byHost["api.binance.com"].maxRolling60s,
    posts: workload.posts, deletes: workload.deletes, sql_calls: workload.sql,
    injected_503: fixture.requests.filter(row => row.status === 503).length,
    injected_429: fixture.requests.filter(row => row.status === 429).length }));
  assert.equal(pending.length, 0, JSON.stringify(passes));
  assert.equal(peakActive, 4);
  assert.equal(fixture.requests.filter(row => row.status === 503).length, 1);
  assert.equal(fixture.requests.filter(row => row.status === 429).length, 1);
  assert.equal(workload.deletes, 0);
  assert.deepEqual(workload.sqlErrors, []);
  const current = await Promise.all(engines.map(engine => verifyFinal(fixture, engine.engineId, engine.expectedGains)));
  assert.equal(fixture.exchange.get(partialOrder.exchange_order_id).status, "PARTIALLY_FILLED");
  const [partialLedger] = await fixture.service.query(`select o.executed_quantity,
      s.entry_state,s.position_quantity
    from coinops.robot_v1_live_orders o join coinops.robot_v1_live_slots s on s.id=o.slot_id
    where o.exchange_order_id=$1 and o.trading_engine_id=$2`, [partialOrder.exchange_order_id, partial.engineId]);
  assert.equal(Number(partialLedger.executed_quantity), .001);
  assert.equal(partialLedger.entry_state, "OPEN");
  assert.equal(Number(partialLedger.position_quantity), .021);
  const replay = fixture.beginMeasurement();
  const result = await shardedEngineMap(current, () => "executor-03", 4, run => fixture.advance(run), 0);
  assert.ok(result.every(report => report.status === "OK"));
  assert.equal(fixture.report(replay).posts, 0);
  assert.equal(fixture.report(replay).deletes, 0);
});

test("canonical financial load: interrupted lease-holder resumes after durable SELL credit", { timeout: 120_000 }, async t => {
  const rpc = "credit_robot_v1_live_closed_slot";
  const fixture = await createFullAdvanceFixture({ slotCount: 25, slotCapital: 11, fillCount: 25,
    interruptAfter: { rpc, count: 17 } });
  t.after(() => fixture.close());
  const old = fixture.advance();
  const stopped = await Promise.race([fixture.waitForInterruption(), old.then(result => assert.fail(JSON.stringify(result)))]);
  assert.deepEqual(stopped, { rpc, durableCount: 17 });
  await fixture.restartAfterInterruption();
  const completed = await fixture.advance();
  assert.equal(completed.status, "OK", JSON.stringify(completed));
  await verifyFinal(fixture, offlineId(4), 25);
  const workload = fixture.report();
  assert.deepEqual(workload.sqlErrors, []);
  assert.equal(workload.posts, 3);
  assert.equal(workload.deletes, 0);
});

test(`canonical financial load: ${engineCount} concentrated engines under simulated IP quota`, { timeout: 300_000 }, async t => {
  const limit = 6000;
  const fixture = await createFullAdvanceFixture({ slotCount: 25, slotCapital: 11, fillCount: 25,
    httpDelayMs: i => [1, 2, 4, 7, 12][i % 5], sqlDelayMs: i => [0, 1, 3, 5][i % 4],
    globalOrderLimit: 1000, simulateIpWeightLimit: limit });
  t.after(() => fixture.close());
  const runs = [fixture.run.id];
  for (let i = 1; i < engineCount; i++) runs.push((await fixture.addSibling(i, { fillCount: 25 })).runId);
  const originalLog = console.error;
  const started = performance.now();
  let outcomes;
  try {
    // Every scheduled engine drains its pass before the test checks the result.
    // The fixture captures diagnostics separately from the summarized outcomes.
    console.error = () => {};
    outcomes = await shardedEngineMap(runs, () => "executor-03", 4, async run => {
      try {
        const { status, code } = await fixture.advance(run);
        return { status, code };
      } catch (error) {
        return { status: "BLOCKED", code: error.message };
      }
    }, 0);
  } finally { console.error = originalLog; }
  const refused = fixture.requests.filter(row => row.providerWeightLimit);
  const weights = Object.values(fixture.providerPrivateWeightByMinute());
  const venueOrders = [...fixture.exchange.values()];
  assert.ok(refused.length > 0, "fixture did not saturate its modeled IP window");
  assert.ok(weights.length && weights.every(weight => weight <= limit));
  assert.ok(outcomes.some(outcome => outcome.status !== "OK"));
  assert.equal(new Set(venueOrders.map(order => order.clientOrderId)).size, venueOrders.length);
  assert.equal(fixture.report().deletes, 0);
  console.log(JSON.stringify({ workload: "CANONICAL_PGLITE_SIMULATED_IP_WEIGHT_PRESSURE", engines: engineCount,
    slot_count: 25, duration_ms: performance.now() - started, window_limit: limit,
    weights_by_minute: weights, rejected_429: refused.length, rejected_429_methods: [...new Set(refused.map(row => row.method))],
    attempted_private_weight: fixture.report().privateWeight, outcomes,
    caveat: "Provider-enforced quota fixture. No simulated IP ban, proven production headroom or multi-window recovery." }));
});

test(`canonical financial load: ${engineCount} engines progress across aligned IP windows`, {
  skip: process.env.COINOPS_OFFLINE_MULTI_WINDOW !== "1",
  timeout: 660_000,
}, async t => {
  const limit = 6000;
  const fixture = await createFullAdvanceFixture({ slotCount: 25, slotCapital: 11, fillCount: 25,
    httpDelayMs: i => [1, 2, 4, 7, 12][i % 5], sqlDelayMs: i => [0, 1, 3, 5][i % 4],
    globalOrderLimit: 1000, simulateIpWeightLimit: limit });
  t.after(() => fixture.close());
  const engines = [offlineId(4)];
  for (let i = 1; i < engineCount; i++) engines.push((await fixture.addSibling(i, { fillCount: 25 })).engineId);
  const attempts = [], expected = engineCount * 25;
  let credited = 0;
  const start = Date.now();
  for (let pass = 0; pass < 9; pass++) {
    const passAt = Date.now(), requestFrom = fixture.requests.length;
    const active = await fixture.service.query(`select id,trading_engine_id from coinops.robot_v1_live_runs
      where trading_engine_id=any($1::uuid[]) and status='ACTIVE' order by trading_engine_id`, [engines]);
    assert.equal(active.length, engineCount, "one active run is required for every engine across rollover");
    const outcomes = await shardedEngineMap(active, () => "executor-03", 4, async row => {
      try {
        const { status, code } = await fixture.advance(row.id);
        return { status, code };
      } catch (error) { return { status: "BLOCKED", code: error.message }; }
    }, Math.floor(passAt / 60_000));
    const [{ gains, unique_gains: unique }] = await fixture.service.query(`select count(*)::int gains,
      count(distinct source_id)::int unique_gains from coinops.robot_v1_monthly_slot_gains`);
    const refused = fixture.requests.slice(requestFrom).filter(row => row.providerWeightLimit);
    const completed = outcomes.filter(result => result.status === "OK").length;
    attempts.push({ pass: pass + 1, started_at: new Date(passAt).toISOString(), duration_ms: Date.now() - passAt,
      gains, incremental_gains: gains - credited, completed, quota_429: refused.length, outcomes,
      weight_by_minute: Object.values(fixture.providerPrivateWeightByMinute()) });
    console.log(JSON.stringify({ case: "CANONICAL_IP_WINDOW", engines: engineCount, ...attempts.at(-1) }));
    assert.equal(unique, gains);
    assert.ok(gains >= credited && gains <= expected);
    credited = gains;
    assert.ok(Object.values(fixture.providerPrivateWeightByMinute()).every(weight => weight <= limit));
    if (gains === expected && completed === engineCount) break;
    if (outcomes.some(result => result.status === "BLOCKED")) break;
    if (pass === 0) fixture.reloadWorker();
    // Wait for the real exchange-minute boundary, including Retry-After. No SQL,
    // lease, order, timestamp or vendor counter is reset to obtain progress.
    const lastThrottle = refused.at(-1)?.at ?? passAt;
    const remaining = (Math.floor(lastThrottle / 60_000) + 1) * 60_000 + 100 - Date.now();
    if (remaining > 0) await delay(remaining);
  }
  const orders = [...fixture.exchange.values()];
  assert.equal(new Set(orders.map(order => order.clientOrderId)).size, orders.length);
  assert.equal(fixture.report().deletes, 0);
  assert.ok(attempts.length > 1 && attempts.some(info => info.quota_429 > 0), "expected restart/rollover under quota pressure");
  console.log(JSON.stringify({ case: "CANONICAL_IP_WINDOW_SUMMARY", engines: engineCount, expected, credited,
    process_max_rss_kib: process.resourceUsage().maxRSS, elapsed_ms: Date.now() - start,
    completed_engines: attempts.at(-1).completed, passes: attempts.length }));
  assert.equal(credited, expected);
  assert.equal(attempts.at(-1).completed, engineCount);
  await Promise.all(engines.map(engine => verifyFinal(fixture, engine, 25)));
});
