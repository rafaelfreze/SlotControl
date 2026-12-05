import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCoordinator } from "../src/coordinator.mjs";

const scope = { product: "CoinOps", projectRef: "otdfpmsegjxpqrzisfmi", schema: "coinops", environment: "REAL",
  tenantId: "00000000-0000-4000-8000-000000000002", shardId: "executor-02" };
const config = { scope, release: "a".repeat(40), mode: "LIVE", intervalMs: 60_000, cycleTimeoutMs: 1000 };
const capabilities = { financialFencing: 1, sharedAuthority: 1, nativeGenerationFencing: 1, scopedDatabaseCredential: 1 };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(patch = {}, options = {}, dependencies = {}) {
  const effects = [], events = [];
  const adapter = { protocol: 2, capabilities, assertLiveReadiness: async () => { effects.push("readiness"); return true; },
    execute: async () => { effects.push("execute"); return { status: "COMPLETED" }; },
    observe: async () => { effects.push("observe"); return { status: "OBSERVED" }; }, ...patch };
  Object.defineProperty(adapter, "authority", { get() { assert.fail("protocol2 must never create shard-wide authority"); } });
  const worker = createCoordinator({ config: { ...config, ...options }, adapter, event: value => events.push(value), ...dependencies });
  return { adapter, worker, effects, events };
}

test("protocol2 delegates the exact partition without fabricated acquire/renew/assert/release or authority ticket", async () => {
  const f = fixture(); let seen;
  f.adapter.execute = async ctx => { seen = ctx; f.effects.push("canonical-partition"); return { status: "COMPLETED", privateReport: "PRIVATE" }; };
  assert.deepEqual(await f.worker.tick(), { status: "COMPLETED" });
  assert.deepEqual(f.effects, ["readiness", "canonical-partition"]);
  assert.deepEqual(seen.scope, scope); assert.equal(seen.release, config.release); assert.equal(seen.source, "NODE_COORDINATOR");
  assert.equal(Object.hasOwn(seen, "authority"), false); assert.equal(Object.hasOwn(seen, "ownerId"), false);
  assert.equal(f.worker.status().cycles, 1); assert.equal(JSON.stringify(f.events).includes("PRIVATE"), false);
  await f.worker.stop();
});

test("all four protocol2 capabilities and a fresh readiness verifier are required independently", async () => {
  for (const key of Object.keys(capabilities))
    for (const value of [undefined, 0, true]) assert.throws(() => fixture({ capabilities: { ...capabilities, [key]: value } }), /FENCING_REQUIRED/);
  assert.throws(() => fixture({ assertLiveReadiness: undefined }), /FENCING_REQUIRED/);
  const f = fixture({ assertLiveReadiness: async () => false });
  assert.deepEqual(await f.worker.tick(), { status: "FAILED", code: "COORDINATOR_LIVE_NOT_CERTIFIED" });
  assert.deepEqual(f.effects, []); await f.worker.stop();
});

test("readiness is rechecked each cycle and cannot be inherited from a previous successful tick", async () => {
  let checks = 0, executed = 0;
  const f = fixture({ assertLiveReadiness: async () => ++checks === 1,
    execute: async () => { executed++; return { status: "COMPLETED" }; } });
  assert.equal((await f.worker.tick()).status, "COMPLETED");
  assert.equal((await f.worker.tick()).code, "COORDINATOR_LIVE_NOT_CERTIFIED");
  assert.equal(checks, 2); assert.equal(executed, 1); await f.worker.stop();
});

test("protocol2 overlap never queues another pass; stop waits for canonical per-engine cleanup", async () => {
  const entered = deferred(), finish = deferred(); let signal, completed = false;
  const f = fixture({ execute: async ctx => { signal = ctx.signal; entered.resolve(); await finish.promise; completed = true; return { status: "COMPLETED" }; } });
  const first = f.worker.tick(); await entered.promise;
  assert.equal((await f.worker.tick()).status, "TICK_ALREADY_RUNNING");
  let drained = false; const stop = f.worker.stop().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(signal.aborted, true); assert.equal(drained, false); assert.equal(completed, false);
  assert.equal((await f.worker.tick()).status, "DRAINING");
  finish.resolve(); await first; await stop; assert.equal(completed, true); assert.equal(f.worker.status().phase, "STOPPED");
});

test("protocol2 timeout aborts cooperatively and does not abandon financial cleanup or release a fake lease", async () => {
  const entered = deferred(), finish = deferred(); let signal;
  const f = fixture({ execute: async ctx => { signal = ctx.signal; entered.resolve(); await finish.promise; } }, { cycleTimeoutMs: 10 });
  const pending = f.worker.tick(); await entered.promise; await delay(20);
  assert.equal(signal.aborted, true); assert.equal(f.worker.status().inFlight, true);
  assert.equal((await f.worker.tick()).status, "TICK_ALREADY_RUNNING");
  finish.resolve(); assert.equal((await pending).code, "COORDINATOR_CYCLE_TIMEOUT");
  assert.equal(f.worker.status().inFlight, false); await f.worker.stop();
});

test("stop during readiness never dispatches a new partition", async () => {
  const entered = deferred(), ready = deferred();
  const f = fixture({ assertLiveReadiness: async () => { entered.resolve(); return ready.promise; } });
  const tick = f.worker.tick(); await entered.promise; const stop = f.worker.stop(); ready.resolve(true);
  assert.equal((await tick).status, "FAILED"); await stop; assert.deepEqual(f.effects, []);
});

test("canonical crash is reported once without automatic retry, leaked errors or a synthetic release", async () => {
  let executions = 0;
  const f = fixture({ execute: async () => { executions++; throw Error("provider token=PRIVATE"); } });
  assert.deepEqual(await f.worker.tick(), { status: "FAILED", code: "COORDINATOR_CYCLE_FAILED" });
  await f.worker.stop(); assert.equal(executions, 1); assert.equal(JSON.stringify(f.events).includes("PRIVATE"), false);
});

test("protocol2 cadence starts one fresh pass after drain without replay, overlap or an extra idle interval", async t => {
  for (const [elapsed, wait] of [[12_000, 48_000], [60_000, 0], [62_356, 0], [240_000, 0]]) {
    await t.test(`cycle lasting ${elapsed}ms waits ${wait}ms after drain`, async () => {
      let clock = 0, sequence = 0, executions = 0, active = 0, peakActive = 0;
      const scheduled = new Map(), firstEntered = deferred(), firstFinish = deferred(), secondEntered = deferred(), secondFinish = deferred();
      const timers = { setTimeout(callback, ms) { const id = ++sequence; scheduled.set(id, { callback, at: clock + ms }); return id; },
        clearTimeout(id) { scheduled.delete(id); } };
      const f = fixture({ execute: async () => {
        executions++; active++; peakActive = Math.max(peakActive, active);
        const entered = executions === 1 ? firstEntered : secondEntered;
        const finish = executions === 1 ? firstFinish : secondFinish;
        entered.resolve(); await finish.promise; active--; return { status: "COMPLETED" };
      } }, { cycleTimeoutMs: 600_000 }, { now: () => clock, timers });
      f.worker.start(); const [firstId, first] = [...scheduled.entries()][0];
      scheduled.delete(firstId); clock = first.at;
      const current = first.callback(); await firstEntered.promise;
      clock += elapsed;
      assert.equal((await f.worker.tick()).status, "TICK_ALREADY_RUNNING");
      assert.equal(executions, 1); assert.equal(f.worker.status().cycles, 0);
      firstFinish.resolve(); await current;
      assert.equal(active, 0); assert.equal(executions, 1); assert.equal(scheduled.size, 1);
      const [nextId, next] = [...scheduled.entries()][0];
      assert.equal(next.at, clock + wait);
      scheduled.delete(nextId); clock = next.at;
      const fresh = next.callback(); await secondEntered.promise;
      assert.equal(executions, 2); assert.equal(peakActive, 1);
      assert.equal(f.effects.filter(effect => effect === "readiness").length, 2);
      assert.equal((await f.worker.tick()).status, "TICK_ALREADY_RUNNING");
      let drained = false; const stop = f.worker.stop().then(() => { drained = true; });
      await Promise.resolve(); assert.equal(drained, false); assert.equal(active, 1);
      secondFinish.resolve(); await fresh; await stop;
      assert.equal(executions, 2); assert.equal(active, 0); assert.equal(scheduled.size, 0);
      assert.equal(f.worker.status().phase, "STOPPED");
    });
  }
});

test("stop removes a fresh overrun callback before another partition can begin", async () => {
  let clock = 0, sequence = 0, executions = 0; const scheduled = new Map();
  const timers = { setTimeout(callback, ms) { const id = ++sequence; scheduled.set(id, { callback, at: clock + ms }); return id; },
    clearTimeout(id) { scheduled.delete(id); } };
  const f = fixture({ execute: async () => { executions++; clock += 240_000; return { status: "COMPLETED" }; } },
    { cycleTimeoutMs: 600_000 }, { now: () => clock, timers });
  f.worker.start(); const [id, first] = [...scheduled.entries()][0]; scheduled.delete(id); clock = first.at;
  await first.callback(); assert.equal(executions, 1); assert.equal(scheduled.size, 1);
  const next = [...scheduled.values()][0]; assert.equal(next.at, clock);
  await f.worker.stop(); assert.equal(scheduled.size, 0);
  await next.callback(); assert.equal(executions, 1); assert.equal(f.worker.status().phase, "STOPPED");
});

test("protocol1 is explicitly fixture-only for LIVE while SHADOW remains compatible", async () => {
  const legacy = { protocol: 1, capabilities, observe: async () => ({ status: "OBSERVED" }),
    assertLiveReadiness: async () => true, execute: async () => ({ status: "COMPLETED" }),
    authority: { acquire() {}, renew() {}, assert() {}, release() {} } };
  assert.throws(() => createCoordinator({ config: { ...config, renewEveryMs: 100 }, adapter: legacy }), /FENCING_REQUIRED/);
  const worker = createCoordinator({ config: { ...config, mode: "SHADOW", renewEveryMs: 100 }, adapter: legacy });
  assert.deepEqual(await worker.tick(), { status: "OBSERVED" }); await worker.stop();
});
