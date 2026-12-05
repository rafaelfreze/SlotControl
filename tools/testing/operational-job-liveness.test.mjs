import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const fixture = createRequire(new URL("./account-pause-sql/package.json", import.meta.url));
const { PGlite } = process.env.PGLITE_MODULE_PATH
  ? createRequire(import.meta.url)(process.env.PGLITE_MODULE_PATH) : fixture("@electric-sql/pglite");
const migrations = ["20261205152143_coinops_operational_job_audit.sql", "20261205154555_coinops_control_plane_liveness.sql"]
  .map(name => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8"));
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jobs = ["live-execution", "live-monitor", "coinops-watchdog", "coinops-capacity", "coinops-push"];

test("isolated control-plane liveness, technical episodes/outbox and public-health RPC", async t => {
  const db = new PGlite(); let serial = 100;
  const scalar = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const role = value => db.exec(`reset role;set role ${value}`);
  const health = async (tenant = 2) => (await scalar("select coinops.read_operational_job_health($1) as result", [id(tenant)])).result;
  const observe = async (observer = "coinops-push", tenant = 2) =>
    (await scalar("select coinops.observe_operational_job_liveness($1,$2) as result", [id(tenant), observer])).result;
  const claim = async (token, observer = "coinops-push", tenant = 2) =>
    (await scalar("select coinops.claim_operational_job_delivery($1,$2,$3) as result", [id(tenant), observer, id(token)])).result;
  const finish = async (delivery, token, outcome, status = null, tenant = 2) =>
    (await scalar("select coinops.finish_operational_job_delivery($1,$2,$3,$4,$5) as result", [id(tenant), delivery, id(token), outcome, status])).result;
  async function sample(job, age = 0, { tenant = 2, outcome = "SUCCEEDED", engineCount = null, duration = 1000 } = {}) {
    await role("postgres");
    await db.query(`insert into coinops.operational_job_audits(tenant_id,invocation_id,job_name,release_sha,started_at,recorded_at,
      duration_ms,rss_bytes,http_status,outcome,engine_count,report_counts,error_codes)
      values($1,$2,$3,$4,clock_timestamp()-$5*interval '1 second'-$6*interval '1 millisecond',
       clock_timestamp()-$5*interval '1 second',$6,100000000,$7,$8,$9,'{}','{}')`,
    [id(tenant), id(serial++), job, "a".repeat(40), age, duration, outcome === "FAILED" ? 503 : 200, outcome, engineCount]);
    await role("service_role");
  }
  async function reset(exclude = []) {
    await role("postgres");
    await db.exec(`delete from coinops.operational_job_deliveries;delete from coinops.operational_job_incidents;
      delete from coinops.operational_job_audits;update coinops.operational_job_monitor_state set armed_at=clock_timestamp()-interval '1 day';`);
    for (const job of jobs.filter(job => !exclude.includes(job))) await sample(job);
    await role("service_role");
  }
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
      create schema coinops;grant usage on schema coinops to anon,authenticated,service_role;
      create table coinops.operators(id uuid primary key,tenant_id uuid,user_id uuid,status text);
      create table coinops.operator_push_subscriptions(id uuid primary key,operator_id uuid,user_id uuid,
       enabled boolean,endpoint text,p256dh text,auth_secret text);
      insert into coinops.operators values('${id(1)}','${id(2)}','${id(3)}','ACTIVE'),('${id(4)}','${id(5)}','${id(6)}','ACTIVE');
      insert into coinops.operator_push_subscriptions values
       ('${id(7)}','${id(1)}','${id(3)}',true,'https://fixture.invalid/private-subscription','fixture-key','fixture-auth'),
       ('${id(8)}','${id(4)}','${id(6)}',true,'https://fixture.invalid/other-tenant','other-key','other-auth'),
       ('${id(9)}','${id(1)}','${id(6)}',true,'https://fixture.invalid/wrong-user','bad-key','bad-auth');
      grant select on coinops.operators,coinops.operator_push_subscriptions to service_role;`);
    for (const migration of migrations) await db.exec(migration);
    await t.test("RLS/grants deny clients, state anchor survives readonly GET and observation", async () => {
      await role("anon"); await assert.rejects(health(), /permission denied/);
      await assert.rejects(observe(), /permission denied/);
      await role("authenticated"); await assert.rejects(health(), /permission denied/);
      await role("service_role");
      const before = await scalar(`select armed_at::text as anchor from coinops.operational_job_monitor_state where tenant_id='${id(2)}'`);
      assert.equal((await health()).status, "WARMING_UP");
      assert.equal((await scalar("select count(*)::int as n from coinops.operational_job_incidents")).n, 0);
      await observe();
      assert.deepEqual(await scalar(`select armed_at::text as anchor from coinops.operational_job_monitor_state where tenant_id='${id(2)}'`), before);
      await assert.rejects(db.exec("update coinops.operational_job_monitor_state set armed_at=now()"), /permission denied/);
      await assert.rejects(health(999), /SCOPE_INVALID/);
    });
    await t.test("missing import/boot completion and hard timeout are detected by configured job deadlines", async () => {
      await reset(["live-execution"]);
      assert.equal((await health()).jobs.find(j => j.job_name === "live-execution").state, "MISSING");
      await sample("live-execution", 419);
      assert.equal((await health()).jobs.find(j => j.job_name === "live-execution").state, "OK");
      await role("postgres"); await db.exec("delete from coinops.operational_job_audits where job_name='live-execution'");
      await sample("live-execution", 421);
      assert.equal((await health()).status, "UNAVAILABLE");
      await reset(["coinops-push"]);await sample("coinops-push", 181);
      const result = await health();assert.equal(result.jobs.find(j => j.job_name === "coinops-push").state, "MISSING");
      assert.equal(result.jobs.find(j => j.job_name === "live-monitor").deadline_seconds, 21720);
    });
    await t.test("three persistent top-level failures fail health, individual financial failures do not", async () => {
      await reset(["live-execution"]);
      for (const age of [130,65,0]) await sample("live-execution", age, { outcome: "FAILED", engineCount: 18 });
      assert.equal((await health()).status, "OK");
      await reset(["live-execution"]);
      for (const age of [130,65]) await sample("live-execution", age, { outcome: "FAILED" });
      assert.equal((await health()).jobs.find(j => j.job_name === "live-execution").state, "OK");
      await sample("live-execution", 0, { outcome: "FAILED" });
      assert.equal((await health()).jobs.find(j => j.job_name === "live-execution").state, "ROOT_FAILURE");
      await reset(["live-execution"]);
      for (const age of [179.5,119.5,59.5,0])await sample("live-execution", age, { outcome: "FAILED" });
      assert.equal((await health()).jobs.find(j => j.job_name === "live-execution").state, "ROOT_FAILURE");
    });
    await t.test("three duration samples near the actual route timeout trigger technical SLOW only", async () => {
      await reset(["coinops-watchdog"]);
      await sample("coinops-watchdog", 120, { duration: 54000 });await sample("coinops-watchdog", 60, { duration: 54000 });
      assert.equal((await health()).jobs.find(j => j.job_name === "coinops-watchdog").state, "OK");
      await sample("coinops-watchdog", 0, { duration: 54000 });
      assert.equal((await health()).jobs.find(j => j.job_name === "coinops-watchdog").state, "SLOW");
      await reset(["live-execution"]);
      for (const age of [120,60,0])await sample("live-execution", age, { duration: 269999 });
      assert.equal((await health()).status, "OK");
    });
    await t.test("future/absent evidence is UNKNOWN and public reads never create incidents or queue", async () => {
      await reset(["live-execution"]);await sample("live-execution", -120);
      const first = await health();assert.equal(first.jobs.find(j => j.job_name === "live-execution").state, "UNKNOWN");
      const counts = await scalar("select (select count(*) from coinops.operational_job_incidents)::int as incidents,(select count(*) from coinops.operational_job_deliveries)::int as deliveries");
      await health();await health();
      assert.deepEqual(await scalar("select (select count(*) from coinops.operational_job_incidents)::int as incidents,(select count(*) from coinops.operational_job_deliveries)::int as deliveries"), counts);
      await role("postgres");await db.exec(`delete from coinops.operational_job_monitor_state where tenant_id='${id(5)}'`);await role("service_role");
      assert.equal((await health(5)).status, "UNKNOWN");
      await sample("coinops-push",100,{tenant:5});
      const earliest = await scalar(`select min(recorded_at)::text as anchor from coinops.operational_job_audits where tenant_id='${id(5)}'`);
      await observe("coinops-capacity",5);
      assert.deepEqual(await scalar(`select armed_at::text as anchor from coinops.operational_job_monitor_state where tenant_id='${id(5)}'`),earliest);
    });
    await t.test("observer episodes/outbox are tenant/user scoped, idempotent and claim exactly once", async () => {
      await reset(["live-execution"]);
      await Promise.all([observe(), observe()]);
      assert.equal((await observe()).delivery_pending,true);
      assert.equal((await scalar("select count(*)::int as n from coinops.operational_job_incidents where resolved_at is null")).n, 1);
      assert.equal((await scalar("select count(*)::int as n from coinops.operational_job_deliveries")).n, 1);
      const [one,two] = await Promise.all([claim(20),claim(21)]);
      assert.equal([one,two].filter(Boolean).length,1);
      const delivered = one ?? two, token = one ? 20 : 21;
      assert.equal(delivered.endpoint, "https://fixture.invalid/private-subscription");
      await assert.rejects(finish(delivered.id,99,"ACCEPTED"), /CLAIM_MISMATCH/);
      await assert.rejects(finish(delivered.id,token,"ACCEPTED",null,5), /CLAIM_MISMATCH/);
      assert.equal(await finish(delivered.id,token,"ACCEPTED"), true);
      assert.equal(await finish(delivered.id,token,"ACCEPTED"), false);
      assert.equal(await claim(22),null);
    });
    await t.test("ambiguous provider/ACK/expired sender is terminal UNKNOWN, never blindly retried", async () => {
      await reset(["live-execution"]);await observe();const one = await claim(30);
      assert.equal(await finish(one.id,30,"UNKNOWN"),true);assert.equal(await claim(31),null);
      await reset(["live-execution"]);await observe();const acceptedButUnacknowledged = await claim(32);
      await role("postgres");await db.exec(`update coinops.operational_job_deliveries set lease_until=now()-interval '1 second' where id='${acceptedButUnacknowledged.id}'`);await role("service_role");
      assert.equal(await claim(33),null);
      const row = await scalar(`select status,completion_outcome,error_code,attempt_count from coinops.operational_job_deliveries where id='${acceptedButUnacknowledged.id}'`);
      assert.deepEqual(row,{status:"FAILED",completion_outcome:"UNKNOWN",error_code:"DELIVERY_OUTCOME_UNKNOWN",attempt_count:1});
    });
    await t.test("proven HTTP rejection has bounded backoff/retries; invalid subscription is not resubmitted", async () => {
      await reset(["live-execution"]);await observe();let current;
      for (const token of [40,41,42]) {
        current = await claim(token);assert.ok(current);
        await finish(current.id,token,"REJECTED",503);
        assert.equal(await claim(80+token),null);
        await role("postgres");await db.exec("update coinops.operational_job_deliveries set next_attempt_at=now()-interval '1 second'");await role("service_role");
      }
      assert.equal((await scalar(`select status,attempt_count from coinops.operational_job_deliveries where id='${current.id}'`)).status,"FAILED");
      assert.equal(await claim(43),null);
      await reset(["live-execution"]);await observe();const gone = await claim(44);
      await finish(gone.id,44,"REJECTED",410);assert.equal(await claim(45),null);
      assert.equal((await scalar(`select enabled from coinops.operator_push_subscriptions where id='${id(7)}'`)).enabled,true);
    });
    await t.test("fresh completion closes technical episode without touching financial state; capacity watches push independently", async () => {
      await reset(["live-execution"]);await observe();
      await sample("live-execution");await observe();
      assert.equal((await observe()).delivery_pending,false);
      assert.equal((await scalar("select count(*)::int as n from coinops.operational_job_incidents where resolved_at is null")).n,0);
      assert.equal((await scalar("select status from coinops.operational_job_deliveries")).status,"EXPIRED");
      await reset(["coinops-push"]);await observe();
      assert.equal((await scalar("select count(*)::int as n from coinops.operational_job_incidents")).n,0);
      await observe("coinops-capacity");const result=await claim(50,"coinops-capacity");
      assert.equal(result.job_name,"coinops-push");
      assert.equal((await scalar("select count(*)::int as n from pg_tables where schemaname='coinops' and tablename like 'robot_v1%'")).n,0);
    });
  } finally { await db.close(); }
});
