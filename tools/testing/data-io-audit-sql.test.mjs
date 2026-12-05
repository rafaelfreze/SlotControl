import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const fixture = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = process.env.PGLITE_MODULE_PATH
  ? createRequire(import.meta.url)(process.env.PGLITE_MODULE_PATH) : fixture("@electric-sql/pglite");
const base = readFileSync(new URL("../../supabase/migrations/20261205152143_coinops_operational_job_audit.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../supabase/migrations/20261205170927_coinops_decoded_payload_telemetry.sql", import.meta.url), "utf8");
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const counters = extra => ({ requests: 2, responses: 2, request_errors: 0, decoded_payload_bytes: 12345,
  completed: 1, cancelled: 1, body_errors: 0, unmeasured: 0, open_responses: 0, ...extra });
const dataIo = categories => ({ version: 1, metric: "decoded_payload_bytes", saturated: false, categories: categories ?? { LEDGER: counters() } });

test("decoded-payload audit migration retains privacy, historical meaning, isolation and immutable replay", async t => {
  const db = new PGlite();let serial = 10;
  const scalar = async (sql, args = []) => (await db.query(sql, args)).rows[0];
  const observation = (number = serial++, data = dataIo()) => ({ invocation_id: id(number), job_name: "live-execution", release_sha: "a".repeat(40),
    started_at: new Date().toISOString(), duration_ms: 100, rss_bytes: 500000000, http_status: 200, outcome: "SUCCEEDED",
    engine_count: 18, report_counts: { OK: 18 }, error_codes: [], ...(data === undefined ? {} : { data_io: data }) });
  const record = async (value, tenant = 2) => (await scalar("select coinops.record_operational_job_audit($1,$2::jsonb) as value", [id(tenant), JSON.stringify(value)])).value;
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
      create schema coinops;grant usage on schema coinops to anon,authenticated,service_role;
      create table coinops.operators(id uuid primary key,tenant_id uuid);
      insert into coinops.operators values('${id(1)}','${id(2)}'),('${id(3)}','${id(4)}');`);
    await db.exec(base);
    const historical = observation(5);delete historical.data_io;
    await record(historical);await db.exec(migration);await db.exec("set role service_role");
    await t.test("historical payload absent stays NULL and replays unchanged after migration", async () => {
      assert.equal((await scalar(`select data_io from coinops.operational_job_audits where invocation_id='${id(5)}'`)).data_io,null);
      assert.equal(await record(historical),false);
      const value=observation(6,null);assert.equal(await record(value),true);
      assert.equal((await scalar(`select data_io from coinops.operational_job_audits where invocation_id='${id(6)}'`)).data_io,null);
    });
    await t.test("exact metric/payload is preserved once, with partial consumption explicit", async () => {
      const value=observation(7);assert.equal(await record(value),true);assert.equal(await record(value),false);
      assert.deepEqual((await scalar(`select data_io from coinops.operational_job_audits where invocation_id='${id(7)}'`)).data_io,dataIo());
      await assert.rejects(record({...value,data_io:dataIo({LEDGER:counters({decoded_payload_bytes:12346})})}),/REPLAY_MISMATCH/);
      assert.equal(await record(observation(serial++,dataIo({LEDGER:counters({requests:3,responses:1,completed:0,cancelled:0,open_responses:1})}))),true);
    });
    await t.test("privacy allowlists reject raw paths, IDs, headers and arbitrary labels", async () => {
      for(const bad of [
        {...dataIo(),path:"/private/tenant"},
        {...dataIo(),categories:{"private-user-id":counters()}},
        {...dataIo(),categories:{LEDGER:{...counters(),headers:"Bearer private"}}},
        {...dataIo(),metric:"billable_egress"},
        {...dataIo(),version:"1"},
      ])await assert.rejects(record(observation(serial++,bad)),/DATA_IO_INVALID/);
    });
    await t.test("integer/size bounds and request/body accounting reject malformed measurements", async () => {
      for(const extra of [{requests:-1},{requests:"2"},{decoded_payload_bytes:1.5},{decoded_payload_bytes:9007199254740992},
        {responses:3},{completed:2,cancelled:1},{request_errors:1}]){
        await assert.rejects(record(observation(serial++,dataIo({LEDGER:counters(extra)}))),/DATA_IO_(INVALID|INCONSISTENT)/);
      }
      const incomplete={requests:1,responses:0,request_errors:1,decoded_payload_bytes:0,completed:0,cancelled:0,body_errors:0,unmeasured:0,open_responses:0};
      assert.equal(await record(observation(serial++,dataIo({ROUTING:incomplete}))),true);
    });
    await t.test("existing RLS/grants and tenant scoping remain service-only", async () => {
      await db.exec("reset role;set role anon");await assert.rejects(record(observation()),/permission denied/);
      await assert.rejects(db.query("select data_io from coinops.operational_job_audits"),/permission denied/);
      await db.exec("reset role;set role authenticated");await assert.rejects(record(observation()),/permission denied/);
      await db.exec("reset role;set role service_role");
      await assert.rejects(record(observation(),999),/SCOPE_OR_PAYLOAD_INVALID/);
      await assert.rejects(db.exec("update coinops.operational_job_audits set data_io=null"),/permission denied/);
      const value=observation();assert.equal(await record(value,2),true);assert.equal(await record(value,4),true);
      assert.equal((await scalar("select count(*)::int as n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='coinops' and p.proname='record_operational_job_audit'")).n,1);
      assert.equal((await scalar("select count(*)::int as n from pg_tables where schemaname='coinops'")).n,3);
    });
  } finally {await db.close();}
});
