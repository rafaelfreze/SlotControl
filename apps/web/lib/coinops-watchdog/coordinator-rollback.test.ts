import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadCoordinatorRollbackRuns, planCoordinatorRollback } from "./coordinator-rollback.ts";

const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const first = { run_id: uuid(1), trading_engine_id: uuid(2), shard_id: "executor-01" };
const second = { run_id: uuid(3), trading_engine_id: uuid(4), shard_id: "executor-02" };
const candidate = ({ run_id, trading_engine_id, shard_id }: typeof first) => ({
  run: { id: run_id, trading_engine_id }, shardId: shard_id,
});

test("rollback discovery is off before primary mode and fails closed without distributed authority", async () => {
  const read = async () => assert.fail("the fallback RPC must be skipped");
  assert.deepEqual(await loadCoordinatorRollbackRuns({ primary: false, authority: true, read }), { runs: [], error: false });
  assert.deepEqual(await loadCoordinatorRollbackRuns({ primary: true, authority: false, read }), { runs: [], error: true });
});

test("fallback discovery distinguishes an empty Node fleet view from an unavailable or invalid view", async () => {
  const load = (data: unknown, error: unknown = null) => loadCoordinatorRollbackRuns({ primary: true, authority: true,
    read: async () => ({ data, error }) });
  assert.deepEqual(await load([]), { runs: [], error: false });
  assert.deepEqual(await load([first, second]), { runs: [first, second], error: false });
  assert.deepEqual(await load([first], { status: 503 }), { runs: [], error: true });
  assert.deepEqual(await load([first, { ...first, run_id: uuid(9) }]), { runs: [], error: true });
  assert.deepEqual(await load([first, { ...second, shard_id: "foreign" }]), { runs: [], error: true });
});

test("rollback uses exact current run and shard and replaces a duplicate stale attempt for the engine", () => {
  const active = [candidate(first), candidate(second)];
  const stale = [candidate({ ...first, run_id: uuid(9) }), candidate(second)];
  assert.deepEqual(planCoordinatorRollback([first, { ...second, run_id: uuid(99) }], active, stale, new Set(["executor-01", "executor-02"])),
    { rollback: [active[0]], stale: [stale[1]] });
  assert.deepEqual(planCoordinatorRollback([first, { ...second, shard_id: "executor-01" }], active, stale, new Set(["executor-02"])),
    { rollback: [], stale });
});

test("rollback rotates its own shard queue while leaving stale recovery order first", () => {
  const sibling = { run_id: uuid(5), trading_engine_id: uuid(6), shard_id: "executor-01" };
  const rows = [first, sibling, second];
  const active = rows.map(candidate);
  const stale = [active[2]];
  const plan = planCoordinatorRollback([first, sibling], active, stale, new Set(["executor-01", "executor-02"]), 1);
  assert.deepEqual(plan, { rollback: [active[1], active[0]], stale });
});

test("Watchdog keeps a single bounded work pool and claims rollback with Vercel actor only", () => {
  const server = readFileSync(new URL("./watchdog-server.ts", import.meta.url), "utf8");
  assert.equal(server.match(/shardedEngineMap\(/g)?.length, 1);
  assert.match(server, /shardedEngineMap\(work, \(\{ item \}\) => item\.shardId, 4/);
  assert.match(server, /withCoordinatorActor\("VERCEL", false,\s*\(\) => advanceLiveRun\(item\.run\.id, "WATCHDOG_COORDINATOR_ROLLBACK"\)\)/);
  assert.ok(server.indexOf('service.from("watchdog_checks").upsert(') < server.indexOf('read_live_coordinator_fallback_runs"'));
});

test("only factual Vercel fallback work supplies a live-execution observation", () => {
  const server = readFileSync(new URL("./watchdog-server.ts", import.meta.url), "utf8");
  assert.match(server, /if \(plan\.rollback\.length\) \{[\s\S]*await auditFallback\(async \(\) => \{/);
  assert.match(server, /reports\.slice\(plan\.stale\.length\)/);
  const route = readFileSync(new URL("../../app/api/cron/coinops-watchdog/route.ts", import.meta.url), "utf8");
  assert.match(route, /runServerWatchdog\(\(run\) => auditOperationalCron\(request, "live-execution", run\)\)/);
});
