import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { createExecutorHandler } from "../src/server.mjs";
import { BinanceLiveTransport } from "../src/binance-live.mjs";
import { sha256, requestSignature, ExecutorRejection, ExecutorPreDispatchRejection } from "../src/security.mjs";
import { verifyAccountOrderUnsentProof } from "../../web/lib/execution/account-order-unsent-proof.ts";
import { engineOrderPrefix, durableIntent } from "../src/account-registry.mjs";
import { ACCOUNT_B, engineFixture, registryFixture, credentialEnvironment, intentContext } from "./registry-fixture.mjs";

const secret = "offline-generation-fence-http-secret-not-a-credential", handle = "a".repeat(64);
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const root = resolve(import.meta.dirname, "../test-results");
async function fixture(t, { source = "VERCEL", control = false, initial = false } = {}) {
  await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, "generation-http-"));
  const engine = { ...engineFixture("SOLUSDT", ACCOUNT_B, 7, false), executor_shard_id: "executor-02",
    execution_allowed: true, hard_cap_quote: 250, max_order_quote: 10, account_cap_quote: 1000 };
  const registry = { ...registryFixture([engine]), executor_shard_id: "executor-02" };
  let time = Date.parse("2026-12-05T20:00:00Z"), generation = 1, phase = "PREPARING", order = null, runId = id(52), orderReads = 0;
  let postBehavior = null, cancelBehavior = null, loseAck = false, authorityFailure = null; const mutations = [], verifications = [], acknowledgements = [];
  const now = () => time, clientId = `${engineOrderPrefix(engine)}1-B-0123456789abcd`;
  const proof = requested => ({ protocol: 1, scope: { operator_id: engine.operator_id, exchange_account_id: engine.exchange_account_id,
    trading_engine_id: engine.trading_engine_id, executor_shard_id: "executor-02", environment: "REAL", symbol: "SOLUSDT",
    quote_asset: "USDT", product_id: id(50), tenant_id: id(51), run_id: runId }, owner_id: id(60 + generation),
    generation, source, control, phase: requested, observed_at: new Date(time).toISOString(), expires_at: new Date(time + 30_000).toISOString() });
  const fetcher = async (input, options = {}) => {
    const url = new URL(input), method = options.method ?? "GET";
    if (url.hostname.includes("ipify")) return Response.json({ ip: "203.0.113.10" });
    if (url.pathname === "/api/v3/time") return Response.json({ serverTime: time });
    if (url.pathname === "/api/v3/account") return Response.json({ canTrade: true,
      balances: [{ asset: "USDT", free: "1000", locked: "0" }, { asset: "SOL", free: "10", locked: "0" }, { asset: "BNB", free: "1", locked: "0" }] });
    if (url.pathname === "/sapi/v1/account/apiRestrictions") return Response.json({ ipRestrict: true, enableReading: true,
      enableSpotAndMarginTrading: true, enableWithdrawals: false, enableInternalTransfer: false, permitsUniversalTransfer: false,
      enableMargin: false, enableFutures: false, enableVanillaOptions: false, enablePortfolioMarginTrading: false, enableFixApiTrade: false });
    if (url.pathname === "/api/v3/exchangeInfo") return Response.json({ symbols: [{ symbol: "SOLUSDT", status: "TRADING",
      baseAsset: "SOL", quoteAsset: "USDT", filters: [{ filterType: "LOT_SIZE", minQty: ".001", maxQty: "10000", stepSize: ".001" },
        { filterType: "PRICE_FILTER", minPrice: ".01", maxPrice: "100000", tickSize: ".01" }, { filterType: "NOTIONAL", minNotional: "5" }] }] });
    if (url.pathname === "/api/v3/ticker/price") return Response.json({ symbol: url.searchParams.get("symbol"), price: "100" });
    if (url.pathname === "/api/v3/openOrders") return Response.json([]);
    if (url.pathname === "/api/v3/order" && method === "GET") { orderReads++; return order ? Response.json(order)
      : Response.json({ code: -2013 }, { status: 400 }); }
    if (url.pathname === "/api/v3/order" && ["POST", "DELETE"].includes(method)) {
      mutations.push(method);
      if (method === "POST") {
        order = { symbol: "SOLUSDT", clientOrderId: clientId, orderId: 123, side: "BUY", status: "NEW",
          executedQty: "0", cummulativeQuoteQty: "0", price: "100" };
        if (postBehavior) await postBehavior();
        return Response.json(order);
      }
      if (cancelBehavior) await cancelBehavior();
      order = { ...order, status: "CANCELED" }; return Response.json({ ...order, origClientOrderId: clientId });
    }
    throw Error(`UNEXPECTED_OFFLINE_${method}_${url.pathname}`);
  };
  const options = { secret, stateDirectory: directory, registry, shardId: "executor-02",
    credentialEnvironment, expectedEgressIp: "203.0.113.10", fetcher, now, tradingEnabled: true, killSwitch: false, logger: () => {},
    generationVerifier: async request => {
      assert.equal(request.permit, handle); verifications.push(request.phase);
      if (request.phase === "ACTIVE" && authorityFailure && --authorityFailure.after === 0) {
        authorityFailure = null; throw new ExecutorRejection("EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE", 503);
      }
      if (request.phase === "BARRIER_PENDING" && phase !== "PREPARING" || request.phase === "ACTIVE" && phase !== "ACTIVE") return null;
      return proof(request.phase);
    }, generationAcknowledge: async ({ ack, permit }) => {
      assert.equal(permit, handle);
      const persisted = JSON.parse(await readFile(join(directory, "engine-generations", `${engine.trading_engine_id}.json`), "utf8"));
      assert.equal(persisted.sequence, ack.barrier_sequence); assert.equal(persisted.pending, null);
      acknowledgements.push(ack); phase = "ACTIVE";
      if (loseAck) { loseAck = false; throw Error("OFFLINE_LOST_ACK"); }
      return true;
    } };
  let server = createServer(createExecutorHandler(options));
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(async () => { await new Promise(r => server.close(r)); assert.ok(directory.startsWith(root + sep)); await rm(directory, { recursive: true, force: true }); });
  async function send(path, body, key, permit = null) {
    const raw = JSON.stringify(body), nonce = randomUUID().replaceAll("-", ""), timestamp = String(time);
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: {
      "content-type": "application/json", "x-coinops-timestamp": timestamp, "x-coinops-nonce": nonce,
      "x-coinops-body-sha256": sha256(raw), "x-coinops-signature": requestSignature(secret, "POST", path, timestamp, nonce, raw),
      "x-coinops-idempotency-key": key, ...(permit === null ? {} : { "x-coinops-coordinator-authority": permit }) }, body: raw });
    return { status: response.status, body: await response.json(), raw, nonce };
  }
  const createBody = { ...intentContext(engine, clientId), executor_shard_id: "executor-02", clientOrderId: clientId,
    symbol: "SOLUSDT", side: "BUY", ...(initial ? { type: "MARKET", purpose: "INITIAL", quoteOrderQty: "10" }
      : { type: "LIMIT", purpose: "ENTRY", quantity: "0.1", price: "100" }),
    expectedOwnedOpenIds: [], assetCapBrl: 250, globalCapBrl: 1000, assetExposureBeforeBrl: 0, globalExposureBeforeBrl: 0 };
  const barrier = async () => { const requestId = randomUUID(), key = `GENERATION_BARRIER:${requestId}`;
    return send("/v1/admin/engine-generation-barrier", { ...intentContext(engine, key), executor_shard_id: "executor-02", request_id: requestId }, key, handle); };
  return { directory, engine, clientId, mutations, verifications, acknowledgements, createBody, barrier,
    now: () => time, advanceTime: ms => { time += ms; }, orderReads: () => orderReads,
    restart: async () => { await new Promise(r => server.close(r)); server = createServer(createExecutorHandler(options));
      await new Promise(r => server.listen(0, "127.0.0.1", r)); },
    nextRun: () => { runId = id(53); generation++; phase = "PREPARING"; },
    existingOrder: () => { order = { symbol: "SOLUSDT", clientOrderId: clientId, orderId: 123, side: "BUY", status: "NEW",
      executedQty: "0", cummulativeQuoteQty: "0", price: "100" }; },
    readUnsent: async (patch = {}) => { const requestId = randomUUID(), key = `GENERATION_UNSENT:${requestId}`;
      return send("/v1/read-generation-unsent", { ...intentContext(engine, key), executor_shard_id: "executor-02", request_id: requestId,
        decision_id: createBody.decision_id, clientOrderId: clientId, origin_action: "CREATE_ORDER", origin_decision_id: createBody.decision_id, ...patch }, key, handle); },
    create: permit => send("/v1/create-order", createBody, clientId, permit),
    cancel: permit => { const key = `CANCEL_UNFILLED:${clientId}`; return send("/v1/cancel-order", {
      ...intentContext(engine, key), executor_shard_id: "executor-02", clientOrderId: clientId, orderId: "123", onlyUnfilled: true }, key, permit); },
    post: behavior => { postBehavior = behavior; }, delete: behavior => { cancelBehavior = behavior; },
    canceled: () => { order = { ...order, status: "CANCELED" }; },
    loseAck: () => { loseAck = true; }, next: () => { generation++; phase = "PREPARING"; },
    failAuthorityAfter: after => { authorityFailure = { after }; },
    partial: () => { order = { ...order, status: "PARTIALLY_FILLED", executedQty: ".04", cummulativeQuoteQty: "4" }; } };
}

test("native barrier fences missing handles while preserving original financial body and journal hash", async t => {
  const f = await fixture(t), legacy = await f.create(); assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  const claim = durableIntent(f.engine, f.createBody, f.clientId, sha256(legacy.raw), "CREATE_ORDER");
  const journal = join(f.directory, "orders", `${sha256(claim.key)}.json`), before = await readFile(journal, "utf8");
  assert.equal((await f.barrier()).status, 200);
  assert.equal((await f.create()).body.error, "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE");
  const replay = await f.create(handle); assert.equal(replay.status, 200); assert.equal(replay.body.replayed, true);
  assert.equal(replay.raw, legacy.raw); assert.equal(await readFile(journal, "utf8"), before);
  assert.deepEqual(f.mutations, ["POST"]); assert.equal((await f.cancel(handle)).status, 200);
  assert.deepEqual(f.mutations, ["POST", "DELETE"]);
});

test("first native barrier drains a legacy POST and acknowledges only after order idempotency settles", async t => {
  const f = await fixture(t); let started, settle;
  const began = new Promise(r => { started = r; }), finish = new Promise(r => { settle = r; });
  t.after(() => settle());
  f.post(async () => { started(); await finish; });
  const create = f.create(); await began; const barrier = f.barrier();
  await new Promise(r => setTimeout(r, 15)); assert.equal(f.acknowledgements.length, 0);
  settle(); assert.equal((await create).status, 200); assert.equal((await barrier).status, 200);
  assert.deepEqual(f.mutations, ["POST"]);
});

test("pending POST recovers by exact journal and fresh partial owned GET without another POST", async t => {
  const f = await fixture(t); assert.equal((await f.barrier()).status, 200);
  f.post(() => { throw Error("OFFLINE_LOST_POST_ACK"); });
  assert.equal((await f.create(handle)).status, 503); f.partial();
  const recovered = await f.create(handle); assert.equal(recovered.status, 200); assert.equal(recovered.body.replayed, true);
  assert.equal(recovered.body.order.executedQuantity, .04); assert.deepEqual(f.mutations, ["POST"]);
});

test("a new barrier settles previous-generation pending by GET and records no replacement trade", async t => {
  const f = await fixture(t); assert.equal((await f.barrier()).status, 200);
  f.post(() => { throw Error("OFFLINE_LOST_POST_ACK"); }); assert.equal((await f.create(handle)).status, 503);
  f.next(); const barrier = await f.barrier(); assert.equal(barrier.status, 200); assert.equal(barrier.body.generation, 2);
  assert.deepEqual(f.mutations, ["POST"]);
});

test("a lost control-plane ACK replays only the exact fsynced native barrier with a fresh ACTIVE proof", async t => {
  const f = await fixture(t); f.loseAck(); assert.equal((await f.barrier()).status, 503);
  const retry = await f.barrier(); assert.equal(retry.status, 200); assert.equal(retry.body.replayed, true);
  assert.equal(retry.body.barrier_sequence, 1); assert.deepEqual(f.mutations, []);
});

test("UI control and normal Node claims retain separate authority through native ACK and lost-ACK replay", async t => {
  for (const mode of [{ source: "VERCEL", control: true }, { source: "NODE_COORDINATOR", control: false }]) {
    const f = await fixture(t, mode); f.loseAck(); assert.equal((await f.barrier()).status, 503);
    const retry = await f.barrier(); assert.equal(retry.status, 200);
    assert.equal(retry.body.control, mode.control); assert.equal(retry.body.source, mode.source);
    assert.ok(f.acknowledgements.every(ack => ack.control === mode.control && ack.source === mode.source));
  }
});

test("physical transport awaits fresh gate for POST and DELETE and then synchronously checks before fetch", async () => {
  for (const method of ["POST", "DELETE"]) {
    const events = [], transport = new BinanceLiveTransport({ apiKey: "offline", apiSecret: "offline",
      beforeFinancialDispatch: async () => { events.push("fresh-proof"); }, beforeOrderSubmit: () => { events.push("budget"); },
      assertFinancialDispatch: () => { events.push("final-expiry"); throw new ExecutorPreDispatchRejection("EXPIRED", 503); },
      fetcher: async () => { events.push("fetch"); assert.fail("expired mutation"); } });
    transport.offset = 0;
    await assert.rejects(transport.signed(method, "/api/v3/order", { symbol: "SOLUSDT" }), /EXPIRED/);
    assert.deepEqual(events, method === "POST" ? ["fresh-proof", "budget", "final-expiry"] : ["fresh-proof", "final-expiry"]);
    assert.equal(transport.orderPostAttempted, false);
  }
});

const verifyGenerationReceipt = (f, reply, action) => {
  const data = JSON.parse(reply.raw);
  const receipt = verifyAccountOrderUnsentProof(secret, reply.body.unsent_proof, {
    operator_id: f.engine.operator_id, exchange_account_id: f.engine.exchange_account_id,
    trading_engine_id: f.engine.trading_engine_id, executor_shard_id: "executor-02", environment: "REAL", symbol: "SOLUSDT",
    clientOrderId: f.clientId, decision_id: data.decision_id, request_nonce: reply.nonce }, reply.raw, Date.parse("2026-12-05T20:00:00Z"));
  assert.equal(receipt.reason, "EXECUTOR_GENERATION_AUTHORITY"); assert.equal(receipt.action, action);
  assert.equal(receipt.error_code, "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE");
  const tampered = { ...reply.body.unsent_proof, receipt: Buffer.from(JSON.stringify({ ...receipt, reason: "OTHER" })).toString("base64url") };
  assert.throws(() => verifyAccountOrderUnsentProof(secret, tampered, {
    operator_id: f.engine.operator_id, exchange_account_id: f.engine.exchange_account_id,
    trading_engine_id: f.engine.trading_engine_id, executor_shard_id: "executor-02", environment: "REAL", symbol: "SOLUSDT",
    clientOrderId: f.clientId, decision_id: data.decision_id, request_nonce: reply.nonce }, reply.raw, Date.parse("2026-12-05T20:00:00Z")), /UNSENT_PROOF_INVALID/);
};

test("authority admission/physical-boundary outage signs exact non-submission for new CREATE and CANCEL only", async t => {
  for (const action of ["CREATE_ORDER", "CANCEL_ORDER"]) for (const boundary of [1, 2]) {
    const f = await fixture(t);
    if (action === "CANCEL_ORDER") assert.equal((await f.create()).status, 200);
    assert.equal((await f.barrier()).status, 200); f.failAuthorityAfter(boundary);
    const reply = await (action === "CREATE_ORDER" ? f.create(handle) : f.cancel(handle));
    assert.equal(reply.status, 503); assert.ok(reply.body.unsent_proof, JSON.stringify({ action, boundary, response: reply.body })); verifyGenerationReceipt(f, reply, action);
    const kind = action === "CREATE_ORDER" ? "orders" : "cancels";
    const files = await readdir(join(f.directory, kind)).catch(error => { if (error.code === "ENOENT") return []; throw error; });
    assert.equal(files.filter(name => name.endsWith(".pending")).length, 0);
    assert.deepEqual(f.mutations, action === "CREATE_ORDER" ? [] : ["POST"]);
    const resumed = await (action === "CREATE_ORDER" ? f.create(handle) : f.cancel(handle));
    assert.equal(resumed.status, 200); assert.deepEqual(f.mutations, action === "CREATE_ORDER" ? ["POST"] : ["POST", "DELETE"]);
  }
});

test("authority outage with a previous ambiguous POST never signs non-submission or deletes its journal", async t => {
  const f = await fixture(t); assert.equal((await f.barrier()).status, 200);
  f.post(() => { throw Error("OFFLINE_LOST_POST_ACK"); });
  const first = await f.create(handle); assert.equal(first.status, 503); assert.equal(first.body.unsent_proof, undefined);
  const claim = durableIntent(f.engine, f.createBody, f.clientId, sha256(first.raw), "CREATE_ORDER");
  const pending = join(f.directory, "orders", `${sha256(claim.key)}.pending`), before = await readFile(pending, "utf8");
  f.failAuthorityAfter(1); const next = await f.create(handle);
  assert.equal(next.body.error, "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE"); assert.equal(next.body.unsent_proof, undefined);
  assert.equal(await readFile(pending, "utf8"), before); assert.deepEqual(f.mutations, ["POST"]);
  const recovered = await f.create(handle); assert.equal(recovered.status, 200); assert.equal(recovered.body.replayed, true);
  assert.deepEqual(f.mutations, ["POST"]);
});

test("authority outage after an uncertain DELETE cannot masquerade as a never-attempted cancellation", async t => {
  const f = await fixture(t); assert.equal((await f.create()).status, 200); assert.equal((await f.barrier()).status, 200);
  f.delete(() => { throw Error("OFFLINE_LOST_DELETE_ACK"); });
  const first = await f.cancel(handle); assert.equal(first.status, 503); assert.equal(first.body.unsent_proof, undefined);
  const data = JSON.parse(first.raw), claim = durableIntent(f.engine, data, data.idempotency_key, sha256(first.raw), "CANCEL_ORDER");
  const pending = join(f.directory, "cancels", `${sha256(claim.key)}.pending`), before = await readFile(pending, "utf8");
  f.failAuthorityAfter(1); const next = await f.cancel(handle);
  assert.equal(next.body.error, "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE"); assert.equal(next.body.unsent_proof, undefined);
  assert.equal(await readFile(pending, "utf8"), before); assert.deepEqual(f.mutations, ["POST", "DELETE"]);
  f.canceled(); assert.equal((await f.cancel(handle)).status, 200); assert.deepEqual(f.mutations, ["POST", "DELETE"]);
});

test("durable INITIAL non-submission survives lost reply, expired receipt and restart, then authorizes one exact retry", async t => {
  const f = await fixture(t, { initial: true }); assert.equal((await f.barrier()).status, 200);
  f.failAuthorityAfter(2); const lost = await f.create(handle);
  assert.equal(lost.status, 503); assert.ok(lost.body.unsent_proof); assert.deepEqual(f.mutations, []);
  // The web could not persist its in-memory receipt while CP renewal failed.
  // A later process has only the original order/decision identity, no receipt.
  f.advanceTime(120_000); await f.restart(); f.next(); assert.equal((await f.barrier()).status, 200);
  const recovered = await f.readUnsent(); assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.origin_body_sha256, sha256(lost.raw));
  const receipt = verifyAccountOrderUnsentProof(secret, recovered.body.unsent_proof, {
    operator_id: f.engine.operator_id, exchange_account_id: f.engine.exchange_account_id, trading_engine_id: f.engine.trading_engine_id,
    executor_shard_id: "executor-02", environment: "REAL", symbol: "SOLUSDT", clientOrderId: f.clientId,
    decision_id: f.createBody.decision_id, request_nonce: recovered.nonce }, recovered.raw, f.now());
  assert.equal(receipt.origin_body_sha256, sha256(lost.raw)); assert.equal(receipt.bodyHash, sha256(recovered.raw));
  assert.equal(receipt.origin_decision_id, f.createBody.decision_id); assert.equal(receipt.origin_run_id, id(52));
  assert.notEqual(receipt.request_nonce, lost.nonce); assert.deepEqual(f.mutations, []);
  f.advanceTime(1); assert.equal((await f.create(handle)).status, 200);
  assert.equal((await f.create(handle)).body.replayed, true); assert.deepEqual(f.mutations, ["POST"]);
});

test("durable generation proof is never inferred from missing order, foreign identity or tampered evidence", async t => {
  const empty = await fixture(t, { initial: true }); assert.equal((await empty.barrier()).status, 200);
  const absent = await empty.readUnsent(); assert.equal(absent.body.error, "EXECUTOR_GENERATION_UNSENT_NOT_FOUND");
  assert.equal(empty.orderReads(), 0); assert.equal(absent.body.unsent_proof, undefined);
  const f = await fixture(t, { initial: true }); assert.equal((await f.barrier()).status, 200); f.failAuthorityAfter(1);
  const original = await f.create(handle); assert.equal(original.status, 503);
  const foreign = await f.readUnsent({ origin_body_sha256: "0".repeat(64) });
  assert.equal(foreign.body.error, "EXECUTOR_GENERATION_UNSENT_INVALID");
  const engine = join(f.directory, "engine-generations", "unsent-evidence", f.engine.trading_engine_id);
  const file = join(engine, (await readdir(engine))[0]), payload = JSON.parse(await readFile(file, "utf8"));
  payload.record.original_body_sha256 = "0".repeat(64); await writeFile(file, JSON.stringify(payload));
  const tampered = await f.readUnsent(); assert.equal(tampered.body.error, "EXECUTOR_GENERATION_UNSENT_INVALID");
  assert.equal(tampered.body.unsent_proof, undefined); assert.equal(f.orderReads(), 0); assert.deepEqual(f.mutations, []);
});

test("durable generation attestation rejects pending/completed journals and an existing CREATE order", async t => {
  for (const condition of ["pending", "completed", "exchange-order"]) {
    const f = await fixture(t, { initial: true }); assert.equal((await f.barrier()).status, 200); f.failAuthorityAfter(1);
    const original = await f.create(handle); assert.equal(original.status, 503);
    const claim = durableIntent(f.engine, f.createBody, f.clientId, sha256(original.raw), "CREATE_ORDER");
    if (condition === "pending") {
      await mkdir(join(f.directory, "orders"), { recursive: true, mode: 0o700 });
      await writeFile(join(f.directory, "orders", `${sha256(claim.key)}.pending`), claim.bodyHash, { mode: 0o600 });
    } else if (condition === "completed") assert.equal((await f.create(handle)).status, 200);
    else f.existingOrder();
    const result = await f.readUnsent(); assert.notEqual(result.status, 200); assert.equal(result.body.unsent_proof, undefined);
    assert.equal(result.body.error, condition === "exchange-order" ? "EXECUTOR_GENERATION_UNSENT_ORDER_EXISTS" : "EXECUTOR_GENERATION_RECOVERY_JOURNAL_UNPROVEN");
    assert.deepEqual(f.mutations, condition === "completed" ? ["POST"] : []);
  }
});

test("durable evidence from an earlier run cannot reset a successor operation", async t => {
  const f = await fixture(t, { initial: true }); assert.equal((await f.barrier()).status, 200); f.failAuthorityAfter(1);
  assert.equal((await f.create(handle)).status, 503); f.nextRun(); assert.equal((await f.barrier()).status, 200);
  const result = await f.readUnsent(); assert.equal(result.body.error, "EXECUTOR_GENERATION_UNSENT_INVALID");
  assert.equal(result.body.unsent_proof, undefined); assert.equal(f.orderReads(), 0); assert.deepEqual(f.mutations, []);
});

test("durable proof never downgrades an older dispatch fence after wall-clock rollback", async t => {
  const f = await fixture(t, { initial: true }); assert.equal((await f.barrier()).status, 200); f.failAuthorityAfter(1);
  const original = await f.create(handle); assert.equal(original.status, 503);
  assert.equal((await f.readUnsent()).status, 200);
  const claim = durableIntent(f.engine, f.createBody, f.clientId, sha256(original.raw), "CREATE_ORDER");
  const fence = join(f.directory, "orders", `${sha256(claim.key)}.fence`), first = await readFile(fence, "utf8");
  f.advanceTime(-1000); assert.equal((await f.readUnsent()).status, 200); assert.equal(await readFile(fence, "utf8"), first);
  assert.deepEqual(f.mutations, []);
});
