import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { shardedEngineMap } from "./sharded-engine-map.ts";

function fixture(ignoreFilter = false) {
  const selected: string[] = [], executions: string[] = [];
  const engines = ["executor-01", "executor-02"].flatMap((shard, index) =>
    Array.from({ length: index ? 10 : 8 }, (_, n) => ({ id: `${shard}:${n}`,
      operator_id: "operator", exchange_account_id: "same-account", executor_shard_id: shard })));
  let discovery = 0;
  const service = { from(table: string) {
    discovery++;
    const filters = new Map<string, unknown>();
    const chain = { select: () => chain, order: () => chain,
      eq: (key: string, value: unknown) => { filters.set(key, value); return chain; },
      in: (key: string, value: unknown) => { filters.set(key, value); return chain; },
      is: () => chain, maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: (value: unknown) => unknown) => {
        let data: unknown[] = [];
        if (table === "operators") data = [{ id: "operator" }];
        else if (table === "trading_engines") {
          assert.equal(filters.get("environment"), "REAL"); assert.equal(filters.get("status"), "ACTIVE");
          const shard = filters.get("executor_shard_id");
          data = engines.filter(row => !shard || ignoreFilter || row.executor_shard_id === shard);
          if (shard) selected.push(String(shard));
        } else if (table === "robot_v1_live_runs") {
          const ids = filters.get("trading_engine_id") as string[];
          data = engines.filter(row => ids.includes(row.id)).map(row => ({ ...row,
            id: `run:${row.id}`, trading_engine_id: row.id, asset: "SOL", symbol: "SOLUSDT",
            quote_asset: "USDT", status: "ACTIVE", user_id: "user" }));
        } else assert.fail(`Unexpected fixture boundary: ${table}`);
        return Promise.resolve({ data, error: null }).then(resolve);
      } };
    return chain;
  } };
  const dependencies: Record<string, unknown> = {
    "./robot-v1-live-server": { advanceLiveRun: async (id: string) => { executions.push(id); return { status: "OK" }; },
      auditLiveRun: async () => assert.fail("MONITOR is not a read-only shadow operation"),
      resumeLiveRun: async () => assert.fail("No recovery in this fixture") },
    "./sharded-engine-map": { shardedEngineMap }, "./live-read-recovery": { mayRecoverReadOutage: () => false },
    "../supabase/env": { getCoinOpsServiceTenantId: () => "tenant", getSupabaseDataSchema: () => "coinops" },
    "../supabase/service-role": { createServiceRoleClient: () => service },
    "../coinops-watchdog/watchdog-recovery-audit": {}, "./live-cron-log-policy": { liveCronLog: () => null },
  };
  const source = readFileSync(new URL("./live-cron-server.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS } }).outputText;
  const exported: Record<string, unknown> = {};
  new Function("require", "exports", compiled)((name: string) => dependencies[name] ?? {}, exported);
  const run = exported.handleLiveCron as (request: Request, mode: string, partition?: { executorShardId: string }) => Promise<Response>;
  return { run, selected, executions, discovery: () => discovery };
}

const request = () => new Request("https://fixture.invalid/cron", { headers: { authorization: "Bearer fixture" } });
async function configured(action: () => Promise<void>) {
  const names = ["CRON_SECRET", "COINOPS_LIVE_CRON_ENABLED"] as const;
  const old = names.map(name => process.env[name]);
  process.env.CRON_SECRET = "fixture"; process.env.COINOPS_LIVE_CRON_ENABLED = "true";
  try { await action(); } finally {
    names.forEach((name, i) => { if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i]; });
  }
}

test("default Vercel still discovers exactly 18 engines; explicit partitions select 8 and 10 without overlap", async () => {
  await configured(async () => {
    const all = fixture(), first = fixture(), second = fixture();
    assert.equal((await all.run(request(), "EXECUTION")).status, 200);
    assert.equal((await first.run(request(), "EXECUTION", { executorShardId: "executor-01" })).status, 200);
    assert.equal((await second.run(request(), "EXECUTION", { executorShardId: "executor-02" })).status, 200);
    assert.equal(all.executions.length, 18); assert.deepEqual(all.selected, []);
    assert.equal(first.executions.length, 8); assert.equal(second.executions.length, 10);
    assert.equal(new Set([...first.executions, ...second.executions]).size, 18);
    assert.deepEqual([...first.executions, ...second.executions].sort(), all.executions.sort());
  });
});

test("missing auth, invalid shard or foreign discovery never advances any engine", async () => {
  await configured(async () => {
    const unauth = fixture();
    assert.equal((await unauth.run(new Request("https://fixture.invalid"), "EXECUTION")).status, 401);
    assert.equal(unauth.discovery(), 0);
    const invalid = fixture();
    assert.equal((await invalid.run(request(), "EXECUTION", { executorShardId: "all" })).status, 503);
    assert.equal(invalid.discovery(), 0);
    const foreign = fixture(true);
    assert.equal((await foreign.run(request(), "EXECUTION", { executorShardId: "executor-02" })).status, 503);
    assert.deepEqual(foreign.executions, []);
  });
});
