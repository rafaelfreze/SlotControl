import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = require("@electric-sql/pglite");
const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const source = filename => readFileSync(new URL(`../../supabase/migrations/${filename}`, import.meta.url), "utf8");

test("Watchdog fallback discovers explicit Vercel ownership only after handoff", async t => {
  const db = new PGlite({ extensions: { pgcrypto } });
  t.after(() => db.close());
  await db.exec(readFileSync(new URL("./coordinator-authority-fixture.sql", import.meta.url), "utf8"));
  await db.exec(source("20261205191004_coinops_live_coordinator_authority.sql"));
  await db.exec(`create table coinops.operators(id uuid primary key,tenant_id uuid,product_id uuid,user_id uuid,status text);
    insert into coinops.operators values
      ('${uuid(3)}','${uuid(1)}','${uuid(2)}','${uuid(5)}','ACTIVE'),
      ('${uuid(13)}','${uuid(11)}','${uuid(2)}','${uuid(15)}','ACTIVE');
    insert into coinops.executor_shards values('executor-01',true),('executor-02',true),('executor-03',false)
      on conflict(id) do update set enabled=excluded.enabled;`);
  await db.exec(source("20261205203323_coinops_coordinator_watchdog_rollback_fallback.sql"));

  const seed = async (n, { shard = "executor-01", assignmentShard = shard, tenant = 1, operator = 3, user = 5,
    source = "NODE_COORDINATOR", state = "IDLE", runStatus = "ACTIVE", environment = "REAL", engineStatus = "ACTIVE", duplicate = false } = {}) => {
    const engine = uuid(n), run = uuid(n + 1000);
    await db.query(`insert into coinops.trading_engines(id,executor_shard_id,environment,operator_id,status)
      values($1,$2,$3,$4,$5)`, [engine, shard, environment, uuid(operator), engineStatus]);
    const insert = `insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,product_id,operator_id,exchange_account_id,user_id)
      values($1,$2,$3,$4,$5,$6,$7,$8)`;
    const runValues = [uuid(tenant), engine, runStatus, uuid(2), uuid(operator), uuid(4), uuid(user)];
    await db.query(insert, [run, ...runValues]);
    if (duplicate) await db.query(insert, [uuid(n + 2000), ...runValues]);
    if (source) await db.query(`insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state,pending_source)
      values($1,$2,$3,$4,$5,$6)`, [engine, uuid(tenant), assignmentShard, source, state, state === "DRAINING" ? "NODE_COORDINATOR" : null]);
    return { run_id: run, trading_engine_id: engine, shard_id: shard };
  };
  const role = value => db.exec(`reset role; set role ${value}`);
  const read = async (tenant = 1) => (await db.query("select coinops.read_live_coordinator_fallback_runs($1) as items", [tenant === null ? null : uuid(tenant)])).rows[0].items;

  const node = await seed(30);
  await seed(31, { source: null });
  await role("service_role");
  assert.deepEqual(await read(), [], "normal all-Node and legacy engines cannot create fallback work");
  await role("postgres");
  const paused = await seed(32, { source: "VERCEL", runStatus: "PAUSED", shard: "executor-02" });
  await seed(33, { source: "VERCEL", state: "DRAINING" });
  await seed(34, { source: "VERCEL", duplicate: true });
  await seed(35, { source: "VERCEL", shard: "executor-03" });
  await seed(36, { source: "VERCEL", assignmentShard: "executor-02" });
  await seed(37, { source: "VERCEL", user: 15 });
  await seed(38, { source: "VERCEL", environment: "TESTNET" });
  await seed(39, { source: "VERCEL", engineStatus: "INACTIVE" });
  const foreign = await seed(40, { source: "VERCEL", tenant: 11, operator: 13, user: 15 });
  await seed(41, { source: "VERCEL", runStatus: "COMPLETED" });

  await role("service_role");
  assert.deepEqual(await read(), [paused]);
  assert.deepEqual(await read(11), [foreign]);
  assert.deepEqual(await read(99), []);
  await assert.rejects(read(null), error => error.code === "42501");
  for (const denied of ["anon", "authenticated", "coinops_coordinator_writer", "coinops_executor_fence"]) {
    await role(denied);
    await assert.rejects(read(), error => error.code === "42501");
  }

  await role("postgres");
  await db.query("update coinops.live_coordinator_authorities set assigned_source='VERCEL' where trading_engine_id=$1", [node.trading_engine_id]);
  await role("service_role");
  assert.deepEqual(await read(), [node, paused]);
});
