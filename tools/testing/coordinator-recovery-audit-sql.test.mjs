import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = require("@electric-sql/pglite");
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const migration = file => readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), "utf8");
const writer = "coinops_coordinator_writer", handle = "a".repeat(64);
const actions = JSON.stringify([{ action: "VERIFIED_READ_RECOVERY", status: "RESUMED" }]);

test("Node recovery evidence is fenced by the run lease while Watchdog retains its incident-knowledge audit", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  await db.exec(`create schema coinops;create schema private;create schema auth;
    create role anon;create role authenticated;create role service_role bypassrls;create role authenticator noinherit;
    grant usage on schema coinops to anon,authenticated,service_role;
    create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
    create table auth.users(id uuid primary key,role text,aud text,raw_app_meta_data jsonb,raw_user_meta_data jsonb,
      email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
    create table public.products(id uuid primary key,code text);
    create table coinops.viewer_access(user_id uuid);
    create function auth.uid() returns uuid language sql stable as $$select (current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid$$;
    create function auth.role() returns text language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),current_setting('request.jwt.claims',true)::jsonb->>'role')$$;`);
  await db.exec(readFileSync(new URL("./coordinator-data-schema.fixture.sql", import.meta.url), "utf8"));
  await db.exec(migration("20261205191004_coinops_live_coordinator_authority.sql"));
  await db.exec(migration("20261205192143_coinops_restricted_coordinator_data_access.sql"));
  await db.exec("create table coinops.watchdog_checks(shard_id text primary key)");
  await db.exec(migration("20261005124719_add_incident_knowledge_and_trading_slo.sql"));
  await db.exec(`grant select,insert,update on coinops.watchdog_incidents to service_role;
    insert into public.products values('${id(2)}','coinops');
    insert into coinops.executor_shards(id,enabled,egress_ipv4) values('executor-01',true,'192.0.2.1'),('executor-02',true,'192.0.2.2');
    insert into coinops.operators(id,product_id,tenant_id,user_id,status) values ('${id(3)}','${id(2)}','${id(1)}','${id(4)}','ACTIVE');
    insert into coinops.exchange_accounts(id,operator_id,status) values('${id(5)}','${id(3)}','ACTIVE');
    insert into coinops.trading_engines(id,operator_id,exchange_account_id,executor_shard_id,environment,quote_asset,symbol,status) values
      ('${id(12)}','${id(3)}','${id(5)}','executor-01','REAL','BRL','SOLBRL','ACTIVE'),
      ('${id(22)}','${id(3)}','${id(5)}','executor-02','REAL','BRL','SOLBRL','ACTIVE');
    insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,lease_owner,lease_until,product_id,operator_id,exchange_account_id,user_id,quote_asset,symbol)
      values ('${id(11)}','${id(1)}','${id(12)}','ACTIVE','${id(70)}',now()+interval '1 minute','${id(2)}','${id(3)}','${id(5)}','${id(4)}','BRL','SOLBRL');
    insert into private.coordinator_principals(auth_uid,kind,tenant_id,shard_id,status) values ('${id(40)}','COORDINATOR','${id(1)}','executor-01','ACTIVE');
    insert into auth.sessions(id,user_id) values('${id(41)}','${id(40)}');
    insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state,generation,run_id,owner_id,expires_at,barrier_acked_at,handle_sha256)
      select trading_engine_id,tenant_id,'executor-01','NODE_COORDINATOR','ACTIVE',1,id,lease_owner,lease_until,now(),sha256(decode('${handle}','hex'))
      from coinops.robot_v1_live_runs where id='${id(11)}';
    insert into coinops.watchdog_incidents(incident_id,shard_id,account_id,engine_id,incident_key,detected_condition,actions_taken,result) values
      ('${id(50)}','executor-01','${id(5)}','${id(12)}','${id(11)}:EXACT','EXACT','[]','OPEN'),
      ('${id(51)}','executor-01','${id(5)}','${id(12)}','${id(67)}:HISTORICAL','HISTORICAL','[]','OPEN'),
      ('${id(52)}','executor-02','${id(5)}','${id(22)}','${id(21)}:SIBLING','SIBLING','[]','OPEN'),
      ('${id(53)}','executor-02','${id(5)}','${id(12)}','${id(11)}:WRONG_SHARD','WRONG_SHARD','[]','OPEN'),
      ('${id(54)}','executor-01','${id(88)}','${id(12)}','${id(11)}:WRONG_ACCOUNT','WRONG_ACCOUNT','[]','OPEN');`);
  const scope = (await query(`select private.coinops_coordinator_payload(a) as scope
    from coinops.live_coordinator_authorities a where a.trading_engine_id=$1`, [id(12)]))[0].scope;
  const claims = { iss: "https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1", aud: "authenticated", sub: id(40), session_id: id(41),
    role: writer, exp: Math.floor(Date.now() / 1000) + 120,
    app_metadata: { coinops_machine: { kind: "COORDINATOR", tenant_id: id(1), shard_id: "executor-01", environment: "REAL", protocol: 1 } } };
  const login = async (bound = true) => {
    const headers = bound ? { "x-coinops-coordinator-authority": JSON.stringify(scope), "x-coinops-coordinator-handle": handle } : {};
    await db.exec("reset role");
    await query(`select set_config('request.jwt.claims',$1,false),set_config('request.headers',$2,false)`, [JSON.stringify(claims), JSON.stringify(headers)]);
    await db.exec(`set role ${writer}`);
  };
  const update = (incident, result = "RECOVERING") => query(`update coinops.watchdog_incidents
    set actions_taken=$2::jsonb, last_seen_at=clock_timestamp(), last_recovery_attempt_at=clock_timestamp(),
      state_after=$3,result=$3 where incident_id=$1 returning incident_id,result`, [id(incident), actions, result]);

  await login();
  await assert.rejects(update(50), /permission denied for function record_incident_knowledge/);
  await db.exec("reset role");
  await db.exec(migration("20261205223822_coinops_coordinator_recovery_audit_scope.sql"));
  await login(false);
  await assert.rejects(update(50), /COORDINATOR_WRITE_AUTHORITY_LOST/);
  await login();
  assert.deepEqual(await update(50), [{ incident_id: id(50), result: "RECOVERING" }]);
  for (const incident of [51, 53, 54]) await assert.rejects(update(incident), /WATCHDOG_RECOVERY_AUDIT_SCOPE_DENIED/);
  assert.deepEqual(await update(52), []);
  await assert.rejects(update(50, "RECOVERED"), /WATCHDOG_RECOVERY_AUDIT_SCOPE_DENIED/);
  await assert.rejects(query(`select coinops.record_incident_knowledge($1)`, [id(50)]), error => error.code === "42501");
  await assert.rejects(query(`select incident_id from coinops.incident_knowledge_occurrences`), error => error.code === "42501");
  await db.exec("reset role;set role service_role");
  await query(`update coinops.watchdog_incidents set result='RECOVERED',resolved_at=clock_timestamp() where incident_id=$1`, [id(50)]);
  assert.deepEqual(await query(`select occurrences,auto_recoveries from coinops.incident_knowledge where incident_signature='EXACT:UNKNOWN:UNKNOWN'`),
    [{ occurrences: 1, auto_recoveries: 1 }]);
});
