import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = require("@electric-sql/pglite");
const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const source = filename => readFileSync(new URL(`../../supabase/migrations/${filename}`, import.meta.url), "utf8");

test("canonical activation and pristine Node assignment commit or roll back together", async t => {
  const db = new PGlite({ extensions: { pgcrypto } });
  t.after(() => db.close());
  await db.exec(readFileSync(new URL("./coordinator-authority-fixture.sql", import.meta.url), "utf8"));
  await db.exec(source("20261205191004_coinops_live_coordinator_authority.sql"));
  await db.exec(`create table coinops.operators(id uuid primary key,tenant_id uuid,product_id uuid,user_id uuid,status text,kill_switch boolean);
    create table coinops.exchange_accounts(id uuid primary key,status text,kill_switch boolean);
    create table coinops.account_quote_caps(exchange_account_id uuid,quote_asset text,hard_cap_quote numeric);
    create table coinops.executor_capacity_admissions(engine_id uuid,shard_id text,environment text,reserved_weight numeric,expires_at timestamptz);
    alter table coinops.robot_v1_live_runs add column asset text not null default 'SOL',add column strategy_version text not null default 'TEST';
    alter table coinops.robot_v1_live_slots add column position_committed_brl numeric not null default 0;
    alter table coinops.robot_v1_live_events add column product_id uuid,add column user_id uuid,
      add column event_key text,add column details jsonb;
    alter table coinops.robot_v1_live_preparations add column id uuid not null default gen_random_uuid(),
      add column product_id uuid,add column user_id uuid,add column asset text,add column slot_count integer,
      add column live_enabled boolean not null default false,add column configured_live_capital_brl numeric,
      add column max_order_notional_brl numeric,add column max_total_exposure_brl numeric,
      add column config_version integer not null default 1;
    alter table coinops.robot_v1_live_slot_accounts add column gain_count integer not null default 0,
      add column asset text not null default 'SOL',add column balance_brl numeric,add column contribution_brl numeric,
      add column manual_gain_brl numeric not null default 0,add column market_pnl_brl numeric not null default 0,
      add column fees_brl numeric not null default 0;
    insert into coinops.operators values ('${uuid(3)}','${uuid(1)}','${uuid(2)}','${uuid(5)}','ACTIVE',false);
    insert into coinops.exchange_accounts values ('${uuid(4)}','ACTIVE',false);
    insert into coinops.account_quote_caps values ('${uuid(4)}','BRL',500);`);
  const activation = source("20261016161550_configurable_live_engine_slots.sql")
    .match(/CREATE OR REPLACE FUNCTION coinops\.activate_robot_v1_live_cycle\([\s\S]*?end \$function\$\s*;/);
  assert.ok(activation, "use the real canonical 25-slot activation SQL");
  await db.exec(activation[0]);
  await db.exec(source("20261205204235_coinops_coordinator_pristine_activation.sql"));
  const query = async (text, values = []) => (await db.query(text, values)).rows;
  const role = value => db.exec(`reset role; set role ${value}`);
  const activate = async (number, { tenant = 1, shard = "executor-01" } = {}) => (await query(
    "select s.status,s.id from coinops.activate_and_enroll_live_coordinator($1,$2,$3,$4) s",
    [uuid(number + 1000), uuid(tenant), uuid(number), shard]))[0];
  const seed = async (number, { allocation = 250, lease = false, reservation = true, event = true, slotState = "PLANNED", status = "PREPARING" } = {}) => {
    const engine = uuid(number), run = uuid(number + 1000);
    await db.query(`insert into coinops.trading_engines(id,executor_shard_id,environment,slot_count,hard_cap_quote)
      values($1,'executor-01','REAL',25,250)`, [engine]);
    await db.query(`insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,slot_count,product_id,
      operator_id,exchange_account_id,symbol,lease_owner,lease_until)
      values($1,$2,$3,$4,25,$5,$6,$7,'SOLBRL',$8,case when $8::uuid is null then null else now()+interval '1 minute' end)`,
      [run, uuid(1), engine, status, uuid(2), uuid(3), uuid(4), lease ? uuid(99) : null]);
    await db.query(`insert into coinops.robot_v1_live_preparations(trading_engine_id,tenant_id,product_id,user_id,asset,kill_switch,slot_count,
      configured_live_capital_brl,max_order_notional_brl,max_total_exposure_brl)
      values($1,$2,$3,$4,'SOL',true,25,$5,10,$5)`, [engine, uuid(1), uuid(2), uuid(5), allocation]);
    await db.query(`insert into coinops.robot_v1_live_slots(trading_engine_id,tenant_id,run_id,slot_number,entry_state)
      select $1,$2,$3,n,case when n=1 then $4 else 'PLANNED' end from generate_series(1,25) n`, [engine, uuid(1), run, slotState]);
    await db.query(`insert into coinops.robot_v1_live_slot_accounts(trading_engine_id,tenant_id,slot_number,balance_brl,contribution_brl)
      select $1,$2,n,10,10 from generate_series(1,25) n`, [engine, uuid(1)]);
    if (event) await db.query(`insert into coinops.robot_v1_live_events(trading_engine_id,tenant_id,run_id,event_type,event_key)
      values($1,$2,$3,'RUN_PREPARED','RUN_PREPARED')`, [engine, uuid(1), run]);
    if (reservation) await db.query(`insert into coinops.executor_capacity_admissions
      values($1,'executor-01','REAL',900,now()+interval '10 minutes')`, [engine]);
  };
  await seed(30);
  await seed(31, { allocation: 251 });
  await seed(32, { lease: true });
  await seed(33, { reservation: false });
  await seed(34, { event: false });
  await seed(35, { slotState: "ARMED" });
  await seed(36, { status: "ACTIVE" });
  await seed(37);
  await db.query(`insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status)
    values($1,$2,$3,'COMPLETED')`, [uuid(2037), uuid(1), uuid(37)]);
  await role("service_role");
  await assert.rejects(activate(30, { tenant: 11 }), error => error.code === "42501");
  await assert.rejects(activate(30, { shard: "executor-02" }), error => error.code === "42501");
  for (const [number, code] of [[31, "COINOPS_LIVE_ACTIVATION_GATE_FAILED"],
    [32, "COINOPS_COORDINATOR_NEW_ACTIVATION_NOT_PRISTINE"], [33, "COINOPS_COORDINATOR_NEW_ACTIVATION_RESERVATION_REQUIRED"],
    [34, "COINOPS_COORDINATOR_NEW_ACTIVATION_NOT_PRISTINE"], [35, "COINOPS_COORDINATOR_NEW_ACTIVATION_NOT_PRISTINE"],
    [36, "COINOPS_COORDINATOR_NEW_ACTIVATION_NOT_PRISTINE"], [37, "COINOPS_COORDINATOR_NEW_ACTIVATION_NOT_PRISTINE"]])
    await assert.rejects(activate(number), new RegExp(code));
  await role("coinops_coordinator_writer");
  await assert.rejects(activate(30), error => error.code === "42501");

  await role("service_role");
  assert.deepEqual(await activate(30), { status: "ACTIVE", id: uuid(1030) });
  assert.deepEqual(await activate(30), { status: "ACTIVE", id: uuid(1030) });
  await role("postgres");
  const assignments = await query("select trading_engine_id,assigned_source,state,generation,owner_id from coinops.live_coordinator_authorities");
  assert.deepEqual(assignments.map(row => ({ ...row, generation: Number(row.generation) })),
    [{ trading_engine_id: uuid(30), assigned_source: "NODE_COORDINATOR", state: "IDLE", generation: 0, owner_id: null }]);
  assert.deepEqual(await query("select event_key from coinops.robot_v1_live_events where run_id=$1 order by event_key", [uuid(1030)]),
    [{ event_key: "RUN_ACTIVATED" }, { event_key: "RUN_PREPARED" }]);
  assert.deepEqual(await query("select status from coinops.robot_v1_live_runs where id=$1", [uuid(1031)]), [{ status: "PREPARING" }]);
});
