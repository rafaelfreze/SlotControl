import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCoordinator } from "../src/coordinator.mjs";
import { readCoordinatorConfig, validateAuthority } from "../src/config.mjs";
import { readOnlyFetch } from "../src/read-only-fetch.mjs";
import { createShadowObserver } from "../src/shadow-observer.mjs";

const ownerId = "00000000-0000-4000-8000-000000000001";
const scope = { product: "CoinOps", projectRef: "otdfpmsegjxpqrzisfmi", schema: "coinops", environment: "REAL",
  tenantId: "00000000-0000-4000-8000-000000000002", shardId: "executor-02" };
const config = { scope, release: "a".repeat(40), mode: "LIVE", intervalMs: 60_000, cycleTimeoutMs: 1000, renewEveryMs: 100 };
const ticket = (patch = {}) => ({ tenantId: scope.tenantId, shardId: scope.shardId, ownerId, generation: 1,
  source: "NODE_COORDINATOR", expiresAt: new Date(Date.now() + 180_000).toISOString(), ...patch });
function fixture(patch = {}, options = {}) {
  const effects = [], events = [];
  const adapter = { protocol: 1, fixtureOnly: true, capabilities: { financialFencing: 1, nativeGenerationFencing: 1, scopedDatabaseCredential: 1 },
    observe: async () => { effects.push("observe"); return { status: "OBSERVED" }; },
    assertLiveReadiness: async () => { effects.push("readiness"); return true; },
    execute: async () => { effects.push("execute"); return { status: "COMPLETED" }; },
    authority: { acquire: async () => { effects.push("acquire"); return ticket(); },
      assert: async () => { effects.push("assert"); return true; },
      renew: async () => { effects.push("renew"); return ticket(); },
      release: async () => { effects.push("release"); } }, ...patch };
  const worker = createCoordinator({ config: { ...config, ...options }, adapter, ownerId, event: event => events.push(event) });
  return { worker, adapter, effects, events };
}

test("shadow calls only observe; no claim, heartbeat, financial or authority release", async () => {
  const f = fixture({}, { mode: "SHADOW" });
  assert.deepEqual(await f.worker.tick(), { status: "OBSERVED" });
  await f.worker.stop(); assert.deepEqual(f.effects, ["observe"]); assert.equal(f.worker.status().phase, "STOPPED");
});

test("LIVE never runs without native generation fence, scoped credential and canonical signed-readiness verifier", () => {
  for (const capabilities of [{ financialFencing: 1 }, { financialFencing: 1, nativeGenerationFencing: 1 },
    { financialFencing: 1, scopedDatabaseCredential: 1 }])
    assert.throws(() => fixture({ capabilities }), /COORDINATOR_FENCING_REQUIRED/);
  assert.throws(() => fixture({ assertLiveReadiness: undefined }), /COORDINATOR_FENCING_REQUIRED/);
});

test("readiness refusal, standby and invalid identity fail closed before financial work", async () => {
  const no = fixture({ assertLiveReadiness: async () => false });
  assert.equal((await no.worker.tick()).code, "COORDINATOR_LIVE_NOT_CERTIFIED"); assert.deepEqual(no.effects, []);
  const standby = fixture(); standby.adapter.authority.acquire = async () => null;
  assert.equal((await standby.worker.tick()).status, "STANDBY"); assert.deepEqual(standby.effects, ["readiness"]);
  for (const bad of [{ tenantId: "foreign" }, { shardId: "executor-01" }, { ownerId: "foreign" },
    { generation: 0 }, { source: "VERCEL" }, { expiresAt: new Date(Date.now() - 1).toISOString() }]) {
    const f = fixture(); f.adapter.authority.acquire = async () => ticket(bad);
    assert.equal((await f.worker.tick()).status, "FAILED"); assert.deepEqual(f.effects, ["readiness"]);
  }
});

test("LIVE exact scope and release preserve acquisition/assert/execute/release ordering", async () => {
  const f = fixture(); let seen;
  f.adapter.execute = async ctx => { seen = ctx; f.effects.push("execute"); return { status: "COMPLETED", privateBalance: "DO_NOT_LOG" }; };
  assert.deepEqual(await f.worker.tick(), { status: "COMPLETED" });
  assert.deepEqual(f.effects, ["readiness", "acquire", "assert", "execute", "release"]);
  assert.deepEqual(seen.scope, scope); assert.equal(seen.authority.generation, 1); assert.equal(Object.isFrozen(seen.authority), true);
  assert.equal(JSON.stringify(f.events).includes("DO_NOT_LOG"), false);
});

test("overlapping ticks never queue a second financial pass; stop drains before releasing authority", async () => {
  let done, entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const f = fixture({ execute: async () => { entered(); await new Promise(resolve => { done = resolve; }); return { status: "COMPLETED" }; } });
  const first = f.worker.tick(); await enteredPromise;
  assert.deepEqual(await f.worker.tick(), { status: "TICK_ALREADY_RUNNING" });
  const stop = f.worker.stop(); await Promise.resolve(); assert.equal(f.effects.includes("release"), false);
  assert.deepEqual(await f.worker.tick(), { status: "DRAINING" });
  done(); await first; await stop; assert.equal(f.effects.at(-1), "release"); assert.equal(f.worker.status().phase, "STOPPED");
});

test("timeout aborts cooperatively and never abandons an in-flight write or starts another pass", async () => {
  let done, signal;
  const f = fixture({ execute: async ctx => { signal = ctx.signal; await new Promise(resolve => { done = resolve; }); } }, { cycleTimeoutMs: 10 });
  const pending = f.worker.tick(); await delay(20);
  assert.equal(signal.aborted, true); assert.equal(f.effects.includes("release"), false);
  assert.deepEqual(await f.worker.tick(), { status: "TICK_ALREADY_RUNNING" });
  done(); assert.equal((await pending).code, "COORDINATOR_CYCLE_TIMEOUT"); assert.equal(f.effects.at(-1), "release");
});

test("lease renewal loss aborts and drains; a new generation is never accepted mid-cycle", async () => {
  for (const failure of ["network", "generation"]) {
    let done, signal;
    const f = fixture({ execute: async ctx => { signal = ctx.signal; await new Promise(resolve => { done = resolve; }); } }, { renewEveryMs: 5 });
    f.adapter.authority.renew = async () => { if (failure === "network") throw Error("SUPER_PRIVATE_TOKEN"); return ticket({ generation: 2 }); };
    const pending = f.worker.tick(); await delay(20); assert.equal(signal.aborted, true);
    assert.equal(f.effects.includes("release"), false); done(); assert.equal((await pending).status, "FAILED");
    assert.equal(JSON.stringify(f.events).includes("SUPER_PRIVATE_TOKEN"), false);
  }
});

test("successful renewal refreshes the same handle, never financial state", async () => {
  let done, handle;
  const f = fixture({ execute: async ctx => { handle = ctx.authority; await new Promise(resolve => { done = resolve; }); return { status: "COMPLETED" }; } }, { renewEveryMs: 5 });
  const future = new Date(Date.now() + 240_000).toISOString();
  f.adapter.authority.renew = async () => ticket({ expiresAt: future });
  const pending = f.worker.tick(); await delay(12); assert.equal(handle.expiresAt, future);
  done(); assert.equal((await pending).status, "COMPLETED");
});

test("renewal finishing during drain cannot resurrect a timer or outlive its cycle", async () => {
  const active = new Set();
  const timers = { setTimeout(callback, ms) { let id; id = setTimeout(() => { active.delete(id); callback(); }, ms); active.add(id); return id; },
    clearTimeout(id) { active.delete(id); clearTimeout(id); } };
  let finishExecute, finishRenew, renewalEntered;
  const entered = new Promise(resolve => { renewalEntered = resolve; });
  const adapter = fixture().adapter;
  adapter.execute = async () => { await new Promise(resolve => { finishExecute = resolve; }); return { status: "COMPLETED" }; };
  adapter.authority.renew = async () => { renewalEntered(); return new Promise(resolve => { finishRenew = resolve; }); };
  const worker = createCoordinator({ config: { ...config, renewEveryMs: 5 }, adapter, ownerId, timers });
  try {
    const pending = worker.tick(); await entered; finishExecute(); await Promise.resolve(); finishRenew(ticket());
    assert.equal((await pending).status, "COMPLETED"); assert.equal(active.size, 0);
  } finally { await worker.stop(); for (const id of active) clearTimeout(id); }
});

test("failed events do not replay finance; failed release remains visible without retry", async () => {
  let executions = 0, releases = 0;
  const adapter = fixture().adapter;
  adapter.execute = async () => { executions++; throw Error("provider token=PRIVATE"); };
  adapter.authority.release = async () => { releases++; throw Error("provider secret=PRIVATE"); };
  const worker = createCoordinator({ config, adapter, ownerId, event: () => { throw Error("log unavailable"); } });
  assert.equal((await worker.tick()).status, "FAILED"); assert.equal(executions, 1); assert.equal(releases, 1);
  await worker.stop(); assert.equal(releases, 1);
  const releaseOnly = fixture(); releaseOnly.adapter.authority.release = async () => { throw Error("private release failure"); };
  assert.deepEqual(await releaseOnly.worker.tick(), { status: "FAILED", code: "COORDINATOR_RELEASE_FAILED" });
  assert.equal(releaseOnly.worker.status().lastStatus, "COORDINATOR_RELEASE_FAILED");
});

test("configuration defaults to SHADOW, rejects privileged env and preserves explicit shard", () => {
  const env = { SUPABASE_DATA_SCHEMA: "coinops", COINOPS_SERVICE_TENANT_ID: scope.tenantId,
    COINOPS_COORDINATOR_SHARD_ID: "executor-02", COINOPS_COORDINATOR_RELEASE: config.release };
  assert.equal(readCoordinatorConfig(env).mode, "SHADOW");
  for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "COINOPS_EXECUTOR_HMAC_SECRET", "BINANCE_API_SECRET", "COINOPS_EXECUTOR_02_CONFIG_JSON"])
    assert.throws(() => readCoordinatorConfig({ ...env, [name]: "fixture-not-secret" }), /SHADOW_PRIVILEGED_ENV_FORBIDDEN/);
  assert.throws(() => readCoordinatorConfig({ ...env, COINOPS_COORDINATOR_MODE: "LIVE" }), /LIVE_DISABLED/);
  assert.throws(() => readCoordinatorConfig({ ...env, COINOPS_COORDINATOR_INTERVAL_MS: "1" }), /CONFIG_INVALID/);
  assert.throws(() => readCoordinatorConfig({ ...env, NEXT_PUBLIC_SUPABASE_URL: "https://wrong.supabase.co" }), /PROJECT_INVALID/);
  assert.throws(() => validateAuthority(ticket({ shardId: "executor-01" }), scope, ownerId), /AUTHORITY_INVALID/);
});

test("read-only fetch blocks all mutation methods and does not forward private payloads", async () => {
  let calls = 0; const fetcher = readOnlyFetch(async () => { calls++; return Response.json({ ok: true }); });
  await fetcher("https://offline.invalid", { method: "GET" });
  for (const method of ["POST", "PATCH", "PUT", "DELETE", "CONNECT"])
    await assert.rejects(fetcher("https://offline.invalid", { method }), /SHADOW_WRITE_FORBIDDEN/);
  await assert.rejects(fetcher(new Request("https://offline.invalid", { method: "POST" })), /SHADOW_WRITE_FORBIDDEN/);
  assert.equal(calls, 1);
});

test("shadow without certified reader is inert; foreign and privileged grants are rejected", async () => {
  let calls = 0;
  const empty = createShadowObserver({ scope, fetcher: () => { calls++; } });
  assert.deepEqual(await empty(), { status: "SHADOW_UNCONFIGURED" }); assert.equal(calls, 0);
  const jwt = role => `fixture.${Buffer.from(JSON.stringify({ role, coinops_tenant_id: scope.tenantId,
    coinops_shard_id: scope.shardId, exp: Math.floor(Date.now() / 1000) + 120 })).toString("base64url")}.fixture`;
  const grant = { projectRef: scope.projectRef, schema: scope.schema, tenantId: scope.tenantId, shardId: scope.shardId,
    role: "coinops_coordinator_reader", expiresAt: new Date(Date.now() + 60000).toISOString(), token: jwt("service_role") };
  assert.throws(() => createShadowObserver({ scope, grant, verifyGrant: async () => true }), /SHADOW_GRANT_INVALID/);
  const unproven = createShadowObserver({ scope, grant: { ...grant, token: jwt("coinops_coordinator_reader") }, verifyGrant: async () => false });
  await assert.rejects(unproven(), /SHADOW_GRANT_UNCERTIFIED/);
});
