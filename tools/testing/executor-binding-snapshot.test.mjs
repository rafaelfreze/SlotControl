import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = require("@electric-sql/pglite");
const migration = readFileSync(new URL("../../supabase/migrations/20261205145500_coinops_executor_binding_snapshot.sql", import.meta.url), "utf8");
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("SQL routing proof keeps tenant, operator, account, and same-symbol shard identities distinct", async () => {
  const db = new PGlite();
  const [tenant, operator, account, engine, sibling, foreignTenant] = Array.from({ length: 6 }, (_, i) => uuid(i + 1));
  try {
    await db.exec(`create schema coinops;
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema coinops to anon, authenticated, service_role;
    create table coinops.operators(id uuid primary key, tenant_id uuid, status text);
    create table coinops.exchange_accounts(id uuid primary key, operator_id uuid, executor_shard_id text);
    create table coinops.trading_engines(id uuid primary key, operator_id uuid, exchange_account_id uuid, executor_shard_id text, symbol text);
    create table coinops.executor_shards(id text primary key, egress_ipv4 inet);
    insert into coinops.operators values ('${operator}','${tenant}','ACTIVE');
    insert into coinops.exchange_accounts values ('${account}','${operator}','executor-01');
    insert into coinops.trading_engines values ('${engine}','${operator}','${account}','executor-01','SOLBRL'),
      ('${sibling}','${operator}','${account}','executor-02','SOLBRL');
    insert into coinops.executor_shards values ('executor-01','203.0.113.1'), ('executor-02','203.0.113.2');
    grant select on all tables in schema coinops to service_role,authenticated;`);
    await db.exec(migration);
    const read = async (params = [tenant, operator, account, engine]) =>
      (await db.query("select coinops.read_executor_engine_binding($1,$2,$3,$4) as binding", params)).rows[0].binding;
    await db.exec("set role service_role");
    assert.deepEqual(await read(), {
      operator: { id: operator, tenant_id: tenant, status: "ACTIVE" },
      account: { id: account, operator_id: operator },
      engine: { id: engine, operator_id: operator, exchange_account_id: account, executor_shard_id: "executor-01" },
      shard: { id: "executor-01", egress_ipv4: "203.0.113.1" },
    });
    assert.equal((await read([tenant, operator, account, sibling])).shard.id, "executor-02");
    assert.equal(await read([foreignTenant, operator, account, engine]), null);
    assert.equal(await read([tenant, uuid(7), account, engine]), null);
    assert.equal(await read([tenant, operator, uuid(7), engine]), null);
    assert.equal(await read([tenant, operator, account, uuid(7)]), null);
    await db.exec("reset role");
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(read(), error => error.code === "42501");
      await db.exec("reset role");
    }
  } finally {
    await db.close();
  }
});
