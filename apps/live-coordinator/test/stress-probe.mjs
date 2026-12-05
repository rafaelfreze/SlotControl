import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { bundlePath, sha256 } from "../src/bundle-integrity.mjs";
import { installCompiledFixtureLoader } from "./compiled-fixture-loader.mjs";
import { createFixture } from "./fixtures/financial-io.mjs";

// The fixture exercises the compiled canonical scheduler and strategy graph.
// Scheduling cadence is measured here; real DB, auth, fence and network are not.
const [directory, shard, rawRounds = "32", rawCadence = "0"] = process.argv.slice(2);
const rounds = Number(rawRounds), cadence = Number(rawCadence);
assert.ok(directory && ["executor-01", "executor-02"].includes(shard));
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 120);
assert.ok(Number.isSafeInteger(cadence) && cadence >= 0 && cadence <= 60_000);
const bundleRoot = resolve(directory), engineCount = shard === "executor-01" ? 8 : 10;
for (const key of Object.keys(process.env)) {
  if (/SUPABASE|COINOPS|BINANCE|VERCEL|TOKEN|SECRET|API_KEY/i.test(key)) delete process.env[key];
}
globalThis.fetch = async () => { throw Error("OFFLINE_NETWORK_FORBIDDEN"); };
const manifest = JSON.parse(await readFile(resolve(bundleRoot, "bundle-manifest.json"), "utf8"));
assert.equal(manifest.source_status, "WORKING_TREE");
for (const item of manifest.files) assert.equal(sha256(await readFile(bundlePath(bundleRoot, item.path))), item.sha256);
const loader = installCompiledFixtureLoader(bundleRoot), originalInfo = console.info, originalError = console.error;
let fixture, caseNumber = 0, injected503 = 0, injected429 = 0, peakRss = process.memoryUsage().rss;
const cycles = [];
const startCPU = process.cpuUsage(), start = performance.now();
try {
  const canonical = await import(pathToFileURL(bundlePath(bundleRoot, manifest.entry)).href);
  fixture = createFixture({ count: 18, ioMs: index => [0, 1, 2, 4, 7, 12][(index + caseNumber) % 6],
    strategyVersion: canonical.STRATEGY_VERSION, priorityPolicy: canonical.ENTRY_PRIORITY_POLICY, clientId: canonical.liveClientOrderId });
  const ownEngine = fixture.tables.trading_engines.find(engine => engine.executor_shard_id === shard).id;
  const state = fixture.readLiveExecutorState;
  fixture.readLiveExecutorState = async (scope, ...args) => {
    if (scope.trading_engine_id === ownEngine) {
      if (caseNumber > 0 && caseNumber % 9 === 0 && injected503 < caseNumber / 9) {
        injected503++;
        throw new canonical.LiveReadUnavailable("EXECUTOR_BINANCE_RATE_LIMITED", "/v1/state", 1, 503);
      }
      if (caseNumber > 0 && caseNumber % 11 === 0 && injected429 < caseNumber / 11) {
        injected429++;
        throw new canonical.LiveReadUnavailable("EXECUTOR_BINANCE_RATE_LIMITED", "/v1/state", 1, 429);
      }
    }
    return state(scope, ...args);
  };
  globalThis.__coinopsOffline = fixture;
  globalThis.fetch = fixture.fetch;
  process.env.SUPABASE_DATA_SCHEMA = "coinops";
  process.env.COINOPS_SERVICE_TENANT_ID = fixture.scope.tenant_id;
  process.env.COINOPS_LIVE_CRON_ENABLED = "true";
  process.env.CRON_SECRET = "offline-fixture-only";
  console.info = () => {};
  console.error = () => {};
  const ledger = JSON.stringify([...fixture.ledgers.values()]);
  let target = performance.now();
  for (caseNumber = 1; caseNumber <= rounds; caseNumber++) {
    const wait = target - performance.now();
    if (cadence && wait > 0) await delay(wait);
    const started = performance.now(), from = fixture.dictionaryRequests.length, cpu = process.cpuUsage();
    const response = await canonical.handleLiveCron(new Request("http://offline.invalid/cron", {
      headers: { authorization: "Bearer offline-fixture-only" },
    }), "EXECUTION", { executorShardId: shard });
    const result = await response.json(), duration = performance.now() - started;
    const usage = process.cpuUsage(cpu);
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.reports.length, engineCount);
    assert.ok(result.reports.every(row => row.executor_shard_id === shard && ["OK", "RETRY"].includes(row.status)), JSON.stringify(result));
    const retries = result.reports.filter(row => row.status === "RETRY");
    assert.equal(retries.length, caseNumber % 9 === 0 || caseNumber % 11 === 0 ? 1 : 0);
    const dictionaryReads = fixture.dictionaryRequests.slice(from);
    assert.equal(new Set(dictionaryReads.map(row => row.run_id)).size, engineCount);
    let cold = 0;
    for (const row of dictionaryReads) {
      assert.equal(row.known, row.unchanged ? row.sha256 : null);
      if (!row.unchanged) cold++;
    }
    assert.equal(cold, engineCount);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    cycles.push({ duration_ms: duration, relative_start_ms: started - start,
      start_delay_ms: cadence ? Math.max(0, started - target) : null,
      cpu_ms: (usage.user + usage.system) / 1000, retries: retries.length });
    if (cadence) target += cadence;
  }
  assert.equal(fixture.stats.financial_attempts, 0);
  assert.equal(fixture.stats.financial_writes, 0);
  assert.equal(fixture.stats.control_writes.length, 0);
  assert.equal(JSON.stringify([...fixture.ledgers.values()]), ledger);
  const eventKeys = fixture.tables.robot_v1_live_events.map(row => `${row.trading_engine_id}:${row.event_key}`);
  assert.equal(eventKeys.length, new Set(eventKeys).size);
} finally {
  loader.close();
  delete globalThis.__coinopsOffline;
  console.info = originalInfo;
  console.error = originalError;
}
const usage = process.cpuUsage(startCPU);
const durations = cycles.map(cycle => cycle.duration_ms).sort((a, b) => a - b);
console.log(JSON.stringify({ status: "OFFLINE_CANONICAL_STEADY_LOAD_PASS", os: process.platform, node: process.version,
  workload: "compiled_canonical_graph_scripted_io_no_posts", source_revision: manifest.revision,
  source_modules: manifest.source_modules, shard, engines: engineCount, slots: engineCount * 25, rounds,
  cadence_ms: cadence || null, duration_ms: performance.now() - start, cpu_ms: (usage.user + usage.system) / 1000,
  max_duration_ms: durations.at(-1), p95_duration_ms: durations[Math.ceil(durations.length * .95) - 1],
  cadence_overruns: cadence ? durations.filter(value => value > cadence).length : null,
  peak_cycle_sample_rss_bytes: peakRss, process_max_rss_kib: process.resourceUsage().maxRSS,
  injected_503: injected503, injected_429: injected429, cycles,
  stats: fixture.stats, native_fence_certified: false, production_mutations: 0 }));
