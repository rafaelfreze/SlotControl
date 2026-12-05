import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { createFixture } from "./fixtures/financial-io.mjs";
import { installCompiledFixtureLoader } from "./compiled-fixture-loader.mjs";
import { bundlePath, sha256 } from "../src/bundle-integrity.mjs";

const bundleRoot = resolve(process.argv[2] ?? ""), rounds = Number(process.argv[3] ?? 2);
if (!process.argv[2] || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 12) throw Error("OFFLINE_ARGUMENT_INVALID");
for (const key of Object.keys(process.env)) if (/SUPABASE|COINOPS|BINANCE|VERCEL|TOKEN|SECRET|API_KEY/.test(key)) delete process.env[key];
globalThis.fetch = async () => { throw Error("OFFLINE_NETWORK_FORBIDDEN"); };
const manifest = JSON.parse(await readFile(resolve(bundleRoot, "bundle-manifest.json"), "utf8"));
assert.equal(manifest.source_status, "WORKING_TREE", "this harness never executes a Production release");
for (const item of manifest.files) assert.equal(sha256(await readFile(bundlePath(bundleRoot, item.path))), item.sha256);
const before = process.memoryUsage(), at = performance.now(), loader = installCompiledFixtureLoader(bundleRoot);
const canonical = await import(pathToFileURL(bundlePath(bundleRoot, manifest.entry)).href);
const imported = performance.now(), cpu = process.cpuUsage(), cases = [];
const originalInfo = console.info, originalError = console.error, logs = { info: 0, error: 0 };
console.info = () => { logs.info++; }; console.error = () => { logs.error++; };
let maxRss = process.memoryUsage().rss;
function assertInvocationProof(fixture, from, engines) {
  const grouped = new Map();
  for (const request of fixture.dictionaryRequests.slice(from)) {
    if (!grouped.has(request.run_id)) grouped.set(request.run_id, []);
    grouped.get(request.run_id).push(request);
  }
  assert.equal(grouped.size, engines, "each claimed engine must read its own ledger");
  for (const requests of grouped.values()) {
    assert.equal(requests[0].known, null, "the first read of each invocation must be cold, including the next cycle");
    assert.equal(requests[0].unchanged, false);
    assert.ok(requests.length > 1, "the canonical healthy path must exercise validated dictionary reuse");
    for (const request of requests.slice(1)) {
      assert.equal(request.known, request.sha256, "reuse must present the exact authoritative proof for this engine");
      assert.equal(request.unchanged, true);
    }
  }
  return grouped.size;
}
try {
  for (const shardId of ["executor-01", "executor-02"]) {
    const fixture = createFixture({ count: 18, ioMs: 0, strategyVersion: canonical.STRATEGY_VERSION,
      priorityPolicy: canonical.ENTRY_PRIORITY_POLICY, clientId: canonical.liveClientOrderId });
    globalThis.__coinopsOffline = fixture; globalThis.fetch = fixture.fetch;
    process.env.SUPABASE_DATA_SCHEMA = "coinops"; process.env.COINOPS_SERVICE_TENANT_ID = fixture.scope.tenant_id;
    process.env.COINOPS_LIVE_CRON_ENABLED = "true"; process.env.CRON_SECRET = "offline-fixture-not-a-credential";
    const ledgerBefore = JSON.stringify([...fixture.ledgers.values()]);
    let last, dictionaryInvocations = 0;
    for (let round = 0; round < rounds; round++) {
      const dictionaryFrom = fixture.dictionaryRequests.length;
      const response = await canonical.handleLiveCron(new Request("http://offline.invalid/cron", {
        headers: { authorization: "Bearer offline-fixture-not-a-credential" } }), "EXECUTION", { executorShardId: shardId });
      last = await response.json(); assert.equal(response.status, 200, JSON.stringify(last));
      assert.equal(last.reports.length, shardId === "executor-01" ? 8 : 10);
      assert.ok(last.reports.every(r => r.executor_shard_id === shardId && r.status === "OK"));
      dictionaryInvocations += assertInvocationProof(fixture, dictionaryFrom, last.reports.length);
      maxRss = Math.max(maxRss, process.memoryUsage().rss);
    }
    assert.equal(fixture.stats.financial_attempts, 0); assert.equal(fixture.stats.financial_writes, 0);
    assert.equal(JSON.stringify([...fixture.ledgers.values()]), ledgerBefore);
    assert.equal(fixture.stats.control_writes.length, 0);
    assert.ok(fixture.stats.full_dictionary_reads > 0); assert.ok(fixture.stats.dictionary_reuses > 0);
    cases.push({ shard: shardId, engines: last.reports.length, rounds, status: "PASS",
      dictionary_invocations_checked: dictionaryInvocations, stats: fixture.stats });
  }
  for (const failure of ["state-503", "audit-lost-ack"]) {
    const fixture = createFixture({ count: 18, ioMs: 0, strategyVersion: canonical.STRATEGY_VERSION,
      priorityPolicy: canonical.ENTRY_PRIORITY_POLICY, clientId: canonical.liveClientOrderId,
      lostAuditAck: failure === "audit-lost-ack" });
    globalThis.__coinopsOffline = fixture; globalThis.fetch = fixture.fetch;
    const before = JSON.stringify([...fixture.ledgers.values()]), readState = fixture.readLiveExecutorState;
    let rejected = false;
    if (failure === "state-503") fixture.readLiveExecutorState = async (...args) => {
      if (!rejected && args[0].trading_engine_id === fixture.tables.trading_engines[0].id) {
        rejected = true; throw new canonical.LiveReadUnavailable("EXECUTOR_BINANCE_RATE_LIMITED", "/v1/state", 1, 503);
      }
      return readState(...args);
    };
    let result;
    for (let attempt = 0; attempt < (failure === "state-503" ? 2 : 1); attempt++) {
      const response = await canonical.handleLiveCron(new Request("http://offline.invalid/cron", {
        headers: { authorization: "Bearer offline-fixture-not-a-credential" } }), "EXECUTION", { executorShardId: "executor-01" });
      result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result));
      if (failure === "state-503" && attempt === 0) assert.equal(result.reports.filter(r => r.status === "RETRY").length, 1);
      else assert.ok(result.reports.every(r => r.status === "OK"), JSON.stringify(result));
      maxRss = Math.max(maxRss, process.memoryUsage().rss);
    }
    assert.equal(fixture.stats.financial_attempts, 0); assert.equal(fixture.stats.control_writes.length, 0);
    assert.equal(JSON.stringify([...fixture.ledgers.values()]), before);
    const eventKeys = fixture.tables.robot_v1_live_events.map(row => `${row.trading_engine_id}:${row.event_key}`);
    assert.equal(eventKeys.length, new Set(eventKeys).size, "uncertain audit ACK must not duplicate an immutable event");
    cases.push({ scenario: failure, status: "PASS", stats: fixture.stats });
  }
} finally { loader.close(); delete globalThis.__coinopsOffline; console.info = originalInfo; console.error = originalError; }
const usage = process.cpuUsage(cpu);
console.log(JSON.stringify({ status: "COMPILED_CANONICAL_FIXTURE_PASS", os: process.platform, node: process.version,
  source_revision: manifest.revision, source_modules: manifest.source_modules, import_ms: imported - at,
  cpu_ms: (usage.user + usage.system) / 1000, rss_before: before.rss, peak_rss: maxRss,
  process_max_rss_kib: process.resourceUsage().maxRSS, loader: loader.stats(), logs, cases,
  native_fence_certified: false, sql_distributed_concurrency_certified: false, production_mutations: 0 }));
