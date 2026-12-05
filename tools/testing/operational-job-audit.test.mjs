import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const fixture = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = process.env.PGLITE_MODULE_PATH
  ? createRequire(import.meta.url)(process.env.PGLITE_MODULE_PATH) : fixture("@electric-sql/pglite");
const migration = readFileSync(new URL("../../supabase/migrations/20261205152143_coinops_operational_job_audit.sql", import.meta.url), "utf8");
const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

test("service-only operational audit is immutable, tenant-scoped, bounded, idempotent, and independent of financial tables", async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
      create schema coinops;grant usage on schema coinops to anon,authenticated,service_role;
      create table coinops.operators(id uuid primary key,tenant_id uuid);
      insert into coinops.operators values('${id(1)}','${id(2)}'),('${id(3)}','${id(4)}');`);
    await db.exec(migration);
    const observation = (invocation = 5, extra = {}) => ({ invocation_id: id(invocation), job_name: "live-execution", release_sha: "a".repeat(40),
      started_at: new Date().toISOString(), duration_ms: 100, rss_bytes: 500_000_000, http_status: 200, outcome: "SUCCEEDED",
      engine_count: 18, report_counts: { OK: 18 }, error_codes: [], ...extra });
    const record = (value, tenant = id(2)) => db.query("select coinops.record_operational_job_audit($1,$2::jsonb) as inserted", [tenant, JSON.stringify(value)]);
    const scalar = async sql => (await db.query(sql)).rows[0];
    await db.exec("set role anon"); await assert.rejects(record(observation()), /permission denied/);
    await assert.rejects(db.query("select * from coinops.operational_job_audits"), /permission denied/);
    await db.exec("reset role;set role authenticated"); await assert.rejects(record(observation()), /permission denied/);
    await db.exec("reset role;set role service_role");
    const initial = observation();
    assert.equal((await record(initial)).rows[0].inserted, true);
    assert.equal((await record(initial)).rows[0].inserted, false);
    await assert.rejects(record({ ...initial, duration_ms: 101 }), /REPLAY_MISMATCH/);
    await assert.rejects(db.exec("update coinops.operational_job_audits set http_status=500"), /permission denied/);
    await assert.rejects(db.exec("delete from coinops.operational_job_audits"), /permission denied/);
    await assert.rejects(record(observation(6), id(999)), /SCOPE_OR_PAYLOAD_INVALID/);
    await assert.rejects(record(observation(6, { balance: 100 })), /SCOPE_OR_PAYLOAD_INVALID/);
    await assert.rejects(record(observation(6, { report_counts: { customer_name: 1 } })), /COUNTS_INVALID/);
    await assert.rejects(record(observation(6, { error_codes: ["private error text"] })), /CODE_INVALID/);
    await assert.rejects(record(observation(6, { job_name: "other-product" })), /check constraint/);
    await assert.rejects(record(observation(6, { started_at: "infinity" })), /PAYLOAD_INVALID/);
    await assert.rejects(record(observation(6, { release_sha: "https://private?token=x" })), /check constraint/);
    await assert.rejects(record(observation(6, { rss_bytes: -1 })), /check constraint/);
    // Same invocation in another tenant cannot overwrite/return the first tenant's data.
    assert.equal((await record(observation(5), id(4))).rows[0].inserted, true);
    assert.equal((await scalar("select count(*)::int as n from coinops.operational_job_audits")).n, 2);
    assert.equal((await record(observation(6, { job_name: "coinops-push", engine_count: null, report_counts: {} }))).rows[0].inserted, true);
    await db.exec(`reset role;
      insert into coinops.operational_job_audits
       select '${id(2)}',gen_random_uuid(),job_name,release_sha,started_at,now()-interval '31 days',duration_ms,rss_bytes,http_status,
        outcome,engine_count,report_counts,error_codes from coinops.operational_job_audits cross join generate_series(1,10005)
        where tenant_id='${id(2)}' and invocation_id='${id(5)}';
      insert into coinops.operational_job_audits
       select '${id(4)}',gen_random_uuid(),job_name,release_sha,started_at,now()-interval '31 days',duration_ms,rss_bytes,http_status,
        outcome,engine_count,report_counts,error_codes from coinops.operational_job_audits where tenant_id='${id(4)}' limit 1;
      update coinops.operational_job_audit_maintenance set last_cleanup_day=current_date-1 where tenant_id='${id(2)}';
      set role service_role;`);
    await record(observation(7));
    assert.equal((await scalar(`select count(*)::int as n from coinops.operational_job_audits where tenant_id='${id(2)}' and recorded_at<now()-interval '30 days'`)).n, 5);
    await record(observation(8));
    assert.equal((await scalar(`select count(*)::int as n from coinops.operational_job_audits where tenant_id='${id(2)}' and recorded_at<now()-interval '30 days'`)).n, 5);
    assert.equal((await scalar(`select count(*)::int as n from coinops.operational_job_audits where tenant_id='${id(4)}' and recorded_at<now()-interval '30 days'`)).n, 1);
    assert.equal((await scalar("select count(*)::int as n from pg_tables where schemaname='coinops'")).n, 3);
    assert.equal((await scalar("select relrowsecurity and relforcerowsecurity as secure from pg_class where oid='coinops.operational_job_audits'::regclass")).secure, true);
  } finally { await db.close(); }
});
