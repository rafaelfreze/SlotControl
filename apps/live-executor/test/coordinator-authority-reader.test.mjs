import assert from "node:assert/strict";
import test from "node:test";
import { createCoordinatorAuthorityReader } from "../src/coordinator-authority-reader.mjs";

const NOW = Date.parse("2026-12-05T20:00:00Z"), handle = "a".repeat(64);
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenantId = id(10), shardId = "executor-02";
const scope = { operator_id: id(1), exchange_account_id: id(2), trading_engine_id: id(3), environment: "REAL",
  executor_shard_id: shardId, symbol: "SOLUSDT", quote_asset: "USDT" };
const token = (patch = {}) => `e30.${Buffer.from(JSON.stringify({ role: "coinops_executor_fence", exp: NOW / 1000 + 60,
  app_metadata: { coinops_machine: { tenant_id: tenantId, shard_id: shardId } }, ...patch })).toString("base64url")}.fixture`;
const packet = (patch = {}) => ({ ...scope, product_id: id(9), tenant_id: tenantId, shard_id: shardId, run_id: id(4),
  owner_id: id(5), generation: 1, source: "VERCEL", control: false, state: "ACTIVE", phase: "ACTIVE",
  expires_at: new Date(NOW + 180_000).toISOString(), observed_at: new Date(NOW).toISOString(), ...patch });
const config = { publicApiKey: "sb_publishable_offline_fixture", tenantId, shardId, now: () => NOW, getAccessToken: async () => token() };

test("restricted reader sends only native identity+opaque handle via POST and maps fresh SQL proof", async () => {
  const calls = [], reader = createCoordinatorAuthorityReader({ ...config, fetcher: async (url, init) => {
    calls.push({ url, init }); return Response.json(packet());
  } });
  const proof = await reader.verifyPermit({ scope, permit: handle, phase: "ACTIVE" });
  assert.equal(proof.protocol, 1); assert.equal(proof.scope.tenant_id, tenantId); assert.equal(proof.scope.run_id, id(4));
  assert.equal(proof.scope.quote_asset, "USDT"); assert.equal(proof.generation, 1);
  assert.equal(calls[0].url, "https://otdfpmsegjxpqrzisfmi.supabase.co/rest/v1/rpc/read_live_coordinator_authority");
  assert.equal(calls[0].init.method, "POST"); assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers["x-client-info"], "coinops-executor-authority/1");
  assert.equal(calls[0].init.headers["content-profile"], "coinops");
  assert.deepEqual(JSON.parse(calls[0].init.body), { p_scope: scope, p_handle: handle, p_phase: "ACTIVE" });
  await reader.verifyPermit({ scope, permit: handle, phase: "ACTIVE" }); assert.equal(calls.length, 2, "no authorization cache");
});

test("PREPARING maps to BARRIER_PENDING; absent proof stays absent and never becomes ACTIVE", async () => {
  const reader = createCoordinatorAuthorityReader({ ...config, fetcher: async (_url, init) => {
    assert.equal(JSON.parse(init.body).p_phase, "PREPARING"); return Response.json(packet({ state: "PREPARING", phase: "BARRIER_PENDING" }));
  } });
  assert.equal((await reader.verifyPermit({ scope, permit: handle, phase: "BARRIER_PENDING" })).phase, "BARRIER_PENDING");
  const absent = createCoordinatorAuthorityReader({ ...config, fetcher: async () => Response.json(null) });
  assert.equal(await absent.verifyPermit({ scope, permit: handle, phase: "ACTIVE" }), null);
});

test("native ACK is the only allowed authority mutation and must return the exact ACTIVE namespace", async () => {
  const proof = packet(), ack = { protocol: 1, scope: { ...scope, product_id: proof.product_id, tenant_id: tenantId, run_id: proof.run_id },
    owner_id: proof.owner_id, generation: 1, source: "VERCEL", control: false, barrier_sequence: 2, settled: true };
  const reader = createCoordinatorAuthorityReader({ ...config, fetcher: async (url, init) => {
    assert.ok(url.endsWith("/live_coordinator_authority")); const payload = JSON.parse(init.body);
    assert.equal(payload.p_action, "NATIVE_ACK"); assert.equal(payload.p_handle, handle);
    assert.equal(payload.p_scope.shard_id, shardId); assert.equal(payload.p_scope.owner_id, proof.owner_id);
    return Response.json({ ...proof, trading_engine_id: payload.p_scope.trading_engine_id });
  } });
  assert.equal(await reader.acknowledge({ scope: ack.scope, permit: handle, ack }), true);
  await assert.rejects(reader.acknowledge({ scope: ack.scope, permit: handle, ack: { ...ack, settled: false } }), /AUTHORITY_UNAVAILABLE/);
});

test("wide, expired and foreign scoped credentials are denied before network; unsafe public API keys and URL are denied", async () => {
  for (const claims of [{ role: "service_role" }, { role: "coinops_coordinator_writer" }, { exp: NOW / 1000 - 1 },
    { app_metadata: { coinops_machine: { tenant_id: id(99), shard_id: shardId } } }]) {
    const reader = createCoordinatorAuthorityReader({ ...config, getAccessToken: async () => token(claims), fetcher: () => assert.fail("wide credential") });
    await assert.rejects(reader.verifyPermit({ scope, permit: handle, phase: "ACTIVE" }), /AUTHORITY_UNAVAILABLE/);
  }
  for (const patch of [{ baseUrl: "https://other.supabase.co" }, { publicApiKey: token({ role: "service_role" }) }])
    assert.throws(() => createCoordinatorAuthorityReader({ ...config, ...patch }), /AUTHORITY_UNAVAILABLE/);
});

test("429/503/timeout and ownership mismatch fail closed without retries or fallback", async () => {
  for (const response of [() => Response.json({}, { status: 429 }), () => Response.json({}, { status: 503 }),
    () => { throw Error("OFFLINE_TIMEOUT"); }, () => Response.json(packet({ exchange_account_id: id(99) }))]) {
    let calls = 0; const reader = createCoordinatorAuthorityReader({ ...config, fetcher: async () => { calls++; return response(); } });
    await assert.rejects(reader.verifyPermit({ scope, permit: handle, phase: "ACTIVE" }), /AUTHORITY_UNAVAILABLE/);
    assert.equal(calls, 1);
  }
});

test("restricted ACK preserves UI control=true and Node control=false exactly, including a mismatched reply", async () => {
  for (const mode of [{ source: "VERCEL", control: true }, { source: "NODE_COORDINATOR", control: false }]) {
    const proof = packet(mode), nativeScope = { ...scope, product_id: proof.product_id, tenant_id: tenantId, run_id: proof.run_id };
    const ack = { owner_id: proof.owner_id, generation: 1, ...mode, settled: true, barrier_sequence: 1 };
    let mismatch = false;
    const reader = createCoordinatorAuthorityReader({ ...config, fetcher: async (_url, init) => {
      const body = JSON.parse(init.body); assert.equal(body.p_scope.control, mode.control); assert.equal(body.p_scope.source, mode.source);
      return Response.json({ ...proof, control: mismatch ? !mode.control : mode.control });
    } });
    assert.equal(await reader.acknowledge({ scope: nativeScope, permit: handle, ack }), true);
    mismatch = true; assert.equal(await reader.acknowledge({ scope: nativeScope, permit: handle, ack }), false);
  }
});
