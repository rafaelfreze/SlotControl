import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { resolve, join, sep } from "node:path";
import { createEngineGenerationFence, recoverExactWriteJournal } from "../src/engine-generation-fence.mjs";

const root = resolve(import.meta.dirname, "../test-results");
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = { operator_id: id(1), exchange_account_id: id(2), trading_engine_id: id(3),
  environment: "REAL", executor_shard_id: "executor-02", symbol: "SOLUSDT", quote_asset: "USDT" };
const operation = { action: "CREATE_ORDER", client_order_id: "C2-offline-1-B-0123456789ab", body_sha256: "b".repeat(64) };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, options = {}) {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "generation-"));
  t.after(async () => { assert.ok(directory.startsWith(root + sep)); await rm(directory, { recursive: true, force: true }); });
  let time = Date.parse("2026-12-05T20:00:00Z"), generation = 1, owner = id(6), calls = 0;
  const now = () => time;
  const proof = phase => ({ protocol: 1, scope: { ...scope, product_id: id(4), tenant_id: id(5), run_id: id(7) },
    owner_id: owner, generation, source: "VERCEL", control: false, phase,
    observed_at: new Date(time).toISOString(), expires_at: new Date(time + 30_000).toISOString() });
  const verify = async ({ phase, permit }) => { calls++; assert.equal(permit, "opaque-fixture-only"); return proof(phase); };
  const fence = createEngineGenerationFence({ directory, now, verifyPermit: options.verify ?? verify,
    verificationTimeoutMs: options.timeout ?? 4000 });
  return { directory, fence, now, proof, permit: "opaque-fixture-only", calls: () => calls,
    advance: ms => { time += ms; }, next: () => { generation++; owner = id(6 + generation); } };
}
const write = async (f, work = async () => "settled", patch = {}) => f.fence.execute(scope, f.permit, { ...operation, ...patch },
  async context => { await context.beforeDispatch(); context.assertDispatchReady(); return work(); });

test("legacy remains unfenced until a verified barrier installs monotonic authority; GET does not install", async t => {
  const f = await fixture(t);
  assert.equal(await f.fence.inspect(scope), null);
  const result = await f.fence.execute(scope, null, operation, async c => { await c.beforeDispatch(); c.assertDispatchReady(); return "legacy"; });
  assert.equal(result, "legacy"); assert.equal(f.calls(), 0);
  assert.equal((await f.fence.inspect(scope)).authority, null);
  const ack = await f.fence.barrier(scope, f.permit);
  assert.equal(ack.barrier_sequence, 1); assert.equal(ack.settled, true);
  assert.equal((await f.fence.inspect(scope)).pending, null);
  const replay = await f.fence.barrier(scope, f.permit);
  assert.equal(replay.replayed, true); assert.equal(replay.barrier_sequence, 1);
  await assert.rejects(f.fence.execute(scope, null, operation, () => assert.fail("missing authority")), /AUTHORITY_UNAVAILABLE/);
  assert.equal(await write(f), "settled");
  assert.equal(f.calls(), 4, "barrier/replay plus admission and fresh physical-boundary verification");
});

test("handoff waits for a physically in-flight operation and rejects both old queued and delayed work", async t => {
  const f = await fixture(t), started = deferred(), settle = deferred();
  await f.fence.barrier(scope, f.permit);
  const inFlight = write(f, async () => { started.resolve(); await settle.promise; return "filled"; });
  await started.promise;
  const queued = write(f, () => assert.fail("old queued write"));
  f.next(); let acknowledged = false;
  const barrier = f.fence.barrier(scope, f.permit).then(value => { acknowledged = true; return value; });
  const delayed = write(f, () => assert.fail("handoff-period write"));
  await new Promise(r => setTimeout(r, 10)); assert.equal(acknowledged, false);
  settle.resolve(); assert.equal(await inFlight, "filled");
  await assert.rejects(queued, /HANDOFF_PENDING/);
  assert.equal((await barrier).generation, 2);
  await assert.rejects(delayed, /HANDOFF_PENDING/);
  assert.equal(await write(f), "settled");
});

test("barrier invalidates an in-flight preflight before its physical POST, with no false pending", async t => {
  const f = await fixture(t), started = deferred(), continueRead = deferred();
  await f.fence.barrier(scope, f.permit);
  const preflight = f.fence.execute(scope, f.permit, operation, async c => {
    started.resolve(); await continueRead.promise; await c.beforeDispatch(); c.assertDispatchReady(); assert.fail("POST");
  });
  await started.promise; f.next(); const barrier = f.fence.barrier(scope, f.permit);
  continueRead.resolve(); await assert.rejects(preflight, /STALE|EXPIRED_OR_FENCED/);
  assert.equal((await barrier).generation, 2); assert.equal((await f.fence.inspect(scope)).pending, null);
});

test("expiry after durable intent but before fetch fails synchronously and preserves original journals", async t => {
  const f = await fixture(t); await f.fence.barrier(scope, f.permit);
  const journal = join(f.directory, "original-order.pending"); await writeFile(journal, "immutable-original");
  await assert.rejects(f.fence.execute(scope, f.permit, operation, async c => {
    await c.beforeDispatch(); f.advance(30_001); c.assertDispatchReady(); assert.fail("expired POST");
  }), /EXPIRED_OR_FENCED/);
  assert.equal((await f.fence.inspect(scope)).pending, null);
  assert.equal(await readFile(journal, "utf8"), "immutable-original");
});

test("timeout after POST retains exact ambiguous sidecar across instances and prevents handoff/retry", async t => {
  const f = await fixture(t); await f.fence.barrier(scope, f.permit);
  await assert.rejects(write(f, () => { throw Error("HTTP_503_LOST_ACK"); }), /HTTP_503_LOST_ACK/);
  const before = await f.fence.inspect(scope);
  assert.deepEqual(before.pending.operation, operation); assert.equal(before.authority.generation, 1);
  const restarted = createEngineGenerationFence({ directory: f.directory, now: f.now,
    verifyPermit: async ({ phase }) => f.proof(phase) });
  await assert.rejects(restarted.execute(scope, f.permit, operation, () => assert.fail("duplicate POST")), /AMBIGUOUS_OPERATION/);
  await assert.rejects(restarted.barrier(scope, f.permit), /AMBIGUOUS_OPERATION/);
  assert.deepEqual(await restarted.inspect(scope), before);
});

test("non-Linux crash lock is never broken by PID or age, and a different engine remains operational", { skip: process.platform === "linux" }, async t => {
  const f = await fixture(t);
  const lock = join(f.directory, `${scope.trading_engine_id}.lock`); await writeFile(lock, "unknown-crashed-process", { mode: 0o600 });
  await assert.rejects(f.fence.execute(scope, null, operation, () => assert.fail("orphan bypass")), /BUSY_OR_ORPHANED/);
  await assert.rejects(f.fence.barrier(scope, f.permit), /BUSY_OR_ORPHANED/);
  assert.equal(await readFile(lock, "utf8"), "unknown-crashed-process");
  const sibling = { ...scope, trading_engine_id: id(33) };
  assert.equal(await f.fence.execute(sibling, null, operation, async c => {
    await c.beforeDispatch(); c.assertDispatchReady(); return "sibling";
  }), "sibling");
});

test("real process exit after the dispatch boundary leaves both durable intent and exclusive lock", async t => {
  const f = await fixture(t);
  const moduleUrl = new URL("../src/engine-generation-fence.mjs", import.meta.url).href;
  const script = `import {createEngineGenerationFence} from ${JSON.stringify(moduleUrl)};
    const fence=createEngineGenerationFence({directory:process.argv[1]});
    await fence.execute(${JSON.stringify(scope)},null,${JSON.stringify(operation)},async c=>{
      await c.beforeDispatch();c.assertDispatchReady();process.exit(17);
    });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, f.directory], { stdio: ["ignore", "pipe", "pipe"] });
  let diagnostic = ""; child.stderr.on("data", chunk => { diagnostic += chunk; });
  const exit = await new Promise((yes, no) => { child.once("error", no); child.once("close", (code, signal) => yes({ code, signal })); });
  assert.deepEqual(exit, { code: 17, signal: null }, diagnostic);
  const pending = (await f.fence.inspect(scope)).pending;
  assert.deepEqual(pending.operation, operation);
  const held = process.platform === "linux" ? /AMBIGUOUS_OPERATION/ : /BUSY_OR_ORPHANED/;
  await assert.rejects(f.fence.execute(scope, null, operation, () => assert.fail("post-crash duplicate")), held);
  await assert.rejects(f.fence.barrier(scope, f.permit), held);
  assert.deepEqual((await f.fence.inspect(scope)).pending, pending);
});

test("Linux kernel flock releases after native crash; a pending in-flight HTTP POST recovers only by owned GET+journal", { skip: process.platform !== "linux" }, async t => {
  const f = await fixture(t); let posts = 0, gets = 0, entered;
  const began = new Promise(r => { entered = r; });
  const owned = { symbol: scope.symbol, clientOrderId: operation.client_order_id, orderId: "123", status: "PARTIALLY_FILLED",
    side: "BUY", executedQuantity: .04, cumulativeQuoteQuantity: 4, price: 100 };
  const server = createServer((req, res) => {
    if (req.method === "POST") { posts++; entered(); return; } // exchange accepted, ACK still in flight
    gets++; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(owned));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/order`, journalDirectory = join(f.directory, "orders");
  const descriptor = { ...operation, journal_key: "OFFLINE_EXACT_JOURNAL", journal_kind: "orders", order_id: null, only_unfilled: false };
  const fenceUrl = new URL("../src/engine-generation-fence.mjs", import.meta.url).href;
  const securityUrl = new URL("../src/security.mjs", import.meta.url).href;
  const script = `import {createEngineGenerationFence} from ${JSON.stringify(fenceUrl)};
    import {withWriteIdempotency} from ${JSON.stringify(securityUrl)};
    const fence=createEngineGenerationFence({directory:process.argv[1]});
    await fence.execute(${JSON.stringify(scope)},null,${JSON.stringify(descriptor)},c=>withWriteIdempotency({
      directory:process.argv[2],key:'OFFLINE_EXACT_JOURNAL',bodyHash:${JSON.stringify(operation.body_sha256)},recover:async()=>null,
      execute:async()=>{await c.beforeDispatch();c.assertDispatchReady();
        process.stdin.once('data',()=>process.exit(17));void fetch(process.argv[3],{method:'POST'}).catch(()=>{});
        await new Promise(()=>{});}}));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, f.directory, journalDirectory, endpoint], { stdio: ["pipe", "ignore", "ignore"] });
  const exit = new Promise((yes, no) => { child.once("error", no); child.once("close", code => yes(code)); });
  t.after(async () => { if (child.exitCode === null) child.stdin.end("CRASH\n"); await exit; });
  let deadline;
  try { await Promise.race([began, new Promise((_, no) => { deadline = setTimeout(() => no(Error("OFFLINE_POST_NOT_OBSERVED")), 5000); })]); }
  finally { clearTimeout(deadline); }
  child.stdin.end("CRASH\n");
  assert.equal(await exit, 17); assert.equal(posts, 1);
  assert.ok((await f.fence.inspect(scope)).pending);
  const ack = await f.fence.barrier(scope, f.permit, pending => recoverExactWriteJournal({
    directory: journalDirectory, key: pending.operation.journal_key, bodyHash: pending.operation.body_sha256,
    symbol: scope.symbol, clientOrderId: operation.client_order_id,
    query: async () => (await fetch(endpoint)).json(), recoverable: order => order.clientOrderId === operation.client_order_id }));
  assert.equal(ack.settled, true); assert.equal(posts, 1); assert.equal(gets, 1);
  assert.equal((await f.fence.inspect(scope)).pending, null);
});

test("foreign namespace and stale generation cannot dispatch or replace the engine marker", async t => {
  let answer;
  const f = await fixture(t, { verify: async ({ phase }) => ({ ...answer, phase }) });
  answer = f.proof("BARRIER_PENDING"); await f.fence.barrier(scope, f.permit);
  for (const change of [{ generation: 0 }, { owner_id: id(999) }, { scope: { ...answer.scope, tenant_id: id(999) } },
    { scope: { ...answer.scope, trading_engine_id: id(999) } }, { expires_at: "2020-01-01T00:00:00Z" }]) {
    const previous = answer; answer = { ...answer, ...change };
    await assert.rejects(write(f, () => assert.fail("unowned POST")), /PROOF_INVALID|STALE/); answer = previous;
  }
  await assert.rejects(f.fence.execute({ ...scope, exchange_account_id: id(999) }, f.permit, operation, () => assert.fail("account bypass")), /STATE_INVALID/);
  assert.equal((await f.fence.inspect(scope)).authority.generation, 1);
});

test("a second physical dispatch inside one operation is rejected; partial cancellation may settle without replacement", async t => {
  const f = await fixture(t); await f.fence.barrier(scope, f.permit);
  const result = await f.fence.execute(scope, f.permit, { ...operation, action: "CANCEL_ORDER" }, async c => {
    await c.beforeDispatch(); c.assertDispatchReady();
    assert.throws(() => c.assertDispatchReady(), /DISPATCH_INVALID/);
    return { status: "PARTIALLY_FILLED", executedQuantity: .25 };
  });
  assert.equal(result.executedQuantity, .25); assert.equal((await f.fence.inspect(scope)).pending, null);
});

test("a prior valid generation cannot reinstall authority after a successful handoff", async t => {
  let answer;
  const f = await fixture(t, { verify: async ({ phase }) => ({ ...answer, phase }) });
  answer = f.proof("BARRIER_PENDING"); const old = structuredClone(answer);
  await f.fence.barrier(scope, f.permit);
  f.next(); answer = f.proof("BARRIER_PENDING");
  const next = await f.fence.barrier(scope, f.permit); assert.equal(next.barrier_sequence, 2);
  answer = old;
  await assert.rejects(f.fence.barrier(scope, f.permit), /GENERATION_STALE/);
  await assert.rejects(write(f, () => assert.fail("old generation POST")), /GENERATION_STALE/);
  assert.equal((await f.fence.inspect(scope)).authority.generation, 2);
});

test("429/503/timeout in the restricted authority read causes zero financial attempts and no cached authorization", async t => {
  const f = await fixture(t); let status = 200, requests = 0;
  const server = createServer((req, res) => {
    requests++; res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(f.proof("BARRIER_PENDING")));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise(r => server.close(r)));
  const verify = async ({ signal }) => { const response = await fetch(`http://127.0.0.1:${server.address().port}/authority`, { signal });
    if (!response.ok) throw Error("READ_UNAVAILABLE"); return response.json(); };
  const fence = createEngineGenerationFence({ directory: f.directory, now: f.now, verifyPermit: verify });
  for (status of [429, 503]) await assert.rejects(fence.barrier(scope, f.permit), /AUTHORITY_UNAVAILABLE/);
  assert.equal(await fence.inspect(scope), null); assert.equal(requests, 2);
  const unavailable = createEngineGenerationFence({ directory: f.directory, now: f.now, verificationTimeoutMs: 5,
    verifyPermit: () => new Promise(() => {}) });
  await assert.rejects(unavailable.barrier(scope, f.permit), /AUTHORITY_UNAVAILABLE/);
  assert.equal(await unavailable.inspect(scope), null);
});

test("corrupted persistent state fails closed rather than falling back to legacy", async t => {
  const f = await fixture(t); await f.fence.barrier(scope, f.permit);
  await writeFile(join(f.directory, `${scope.trading_engine_id}.json`), "not-json");
  await assert.rejects(f.fence.execute(scope, null, operation, () => assert.fail("legacy fallback")), /STATE_INVALID/);
});
