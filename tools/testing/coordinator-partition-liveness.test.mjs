import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const require = createRequire(new URL('./account-pause-sql/package.json',import.meta.url));
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const tenant = uuid(1);
const execJob = 'live-execution';
const jobs = [execJob,'live-monitor','coinops-watchdog','coinops-capacity','coinops-push'];
const migration = filename => readFileSync(new URL(`../../supabase/migrations/${filename}`,import.meta.url),'utf8');
const shard = n => `executor-0${n}`;
const dataIo = { version:1,metric:'decoded_payload_bytes',saturated:false,categories:{LEDGER:{
  requests:3,responses:2,request_errors:1,decoded_payload_bytes:120,completed:1,cancelled:0,body_errors:0,unmeasured:0,open_responses:1,
}} };

test('coordinator liveness requires every assigned partition, preserves legacy jobs and reuses the technical outbox',async t=>{
  const db = new PGlite({extensions:{pgcrypto}});
  t.after(()=>db.close());
  let serial=100;
  const query = async (sql,params=[]) => (await db.query(sql,params)).rows;
  const scalar = async (sql,params=[]) => (await query(sql,params))[0].result;
  const setRole = value => db.exec(`reset role; set role ${value}`);
  const health = () => scalar('select coinops.read_operational_job_health($1) result',[tenant]);
  const observe = () => scalar("select coinops.observe_operational_job_liveness($1,'coinops-push') result",[tenant]);
  const live = async () => (await health()).jobs.find(job=>job.job_name===execJob);
  const countOpen = () => scalar("select count(*)::int result from coinops.operational_job_incidents where resolved_at is null and job_name='live-execution'");
  async function machine(shardId,tenantId=tenant) {
    await setRole('coinops_coordinator_writer');
    const claims = { role:'coinops_coordinator_writer',sub:uuid(40),session_id:uuid(41),
      exp:Math.floor(Date.now()/1000)+300,app_metadata:{coinops_machine:{tenant_id:tenantId,shard_id:shardId}} };
    await query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify(claims)]);
  }
  async function legacy(job,age=0) {
    await setRole('postgres');
    await query(`insert into coinops.operational_job_audits(tenant_id,invocation_id,job_name,release_sha,started_at,
      recorded_at,duration_ms,rss_bytes,http_status,outcome,engine_count,report_counts,error_codes)
      values($1,$2,$3,$4,clock_timestamp()-($5+1)*interval '1 second',clock_timestamp()-$5*interval '1 second',
        1000,1000000,200,'SUCCEEDED',2,'{}','{}')`,[tenant,uuid(serial++),job,'a'.repeat(40),age]);
    await setRole('service_role');
  }
  const input = ({age=0,duration=1000,outcome='SUCCEEDED',engines=1,...metrics}={}) => {
    const finish = Date.now()-age*1000;
    return { invocation_id:uuid(serial++),release_sha:'b'.repeat(40),started_at:new Date(finish-duration).toISOString(),
      finished_at:new Date(finish).toISOString(),duration_ms:duration,timeout_ms:240000,outcome,engine_count:engines,...metrics };
  };
  const record = (key,value,actingTenant=tenant) =>
    scalar('select coinops.record_coordinator_partition_check($1,$2,$3) result',[actingTenant,key,JSON.stringify(value)]);
  async function sample(key,options) {
    const value=input(options);
    await machine(key);
    assert.equal((await record(key,value)).status,'RECORDED');
    await setRole('service_role');
    return value;
  }
  async function assign(engine,key,initialAge=600) {
    await setRole('postgres');
    await query(`insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state,assigned_at)
      values($1,$2,$3,'NODE_COORDINATOR','IDLE',clock_timestamp()-$4*interval '1 second')`,
    [uuid(engine),tenant,key,initialAge]);
    await setRole('service_role');
  }
  async function clearChecks(shardId) {
    await setRole('postgres');
    await query('delete from coinops.coordinator_partition_checks where shard_id=$1',[shardId]);
    await setRole('service_role');
  }

  await db.exec(readFileSync(new URL('./coordinator-authority-fixture.sql',import.meta.url),'utf8'));
  await db.exec(`create table coinops.operators(id uuid primary key,tenant_id uuid,user_id uuid,status text);
    create table coinops.operator_push_subscriptions(id uuid primary key,operator_id uuid,user_id uuid,enabled boolean,
      endpoint text,p256dh text,auth_secret text);
    insert into coinops.operators values('${uuid(3)}','${tenant}','${uuid(5)}','ACTIVE');
    insert into coinops.operator_push_subscriptions values('${uuid(8)}','${uuid(3)}','${uuid(5)}',true,
      'https://fixture.invalid','test-p256dh','test-auth');
    grant select on coinops.operators,coinops.operator_push_subscriptions to service_role;`);
  for (const name of ['20261205152143_coinops_operational_job_audit.sql','20261205154555_coinops_control_plane_liveness.sql',
    '20261205170927_coinops_decoded_payload_telemetry.sql','20261205191004_coinops_live_coordinator_authority.sql'])
    await db.exec(migration(name));
  for (const job of jobs) await legacy(job);
  // Resolve and cache the existing function call before moving it. The
  // observer must pick up the replacement without a new DB session.
  assert.equal((await observe()).delivery_pending,false);
  const old = await health();
  await setRole('postgres');
  await db.exec(migration('20261205195300_coinops_coordinator_partition_liveness.sql'));
  await setRole('service_role');
  assert.deepEqual((await health()).jobs,old.jobs);

  await t.test('only the active scoped machine can record private sanitized evidence',async()=>{
    const observation=input({rss_bytes:2000000,report_counts:{OK:1},error_codes:[],data_io:dataIo});
    await assert.rejects(record(shard(1),observation),/permission denied/);
    await machine(shard(1));
    assert.deepEqual(await record(shard(1),observation),{status:'IGNORED'});
    await assert.rejects(record(shard(2),observation),/PRINCIPAL_DENIED/);
    await assert.rejects(record(shard(1),observation,uuid(2)),/PRINCIPAL_DENIED/);
    await assert.rejects(query('select * from coinops.coordinator_partition_checks'),/permission denied/);
    await assert.rejects(health(),/permission denied/);
    await assert.rejects(record(shard(1),{...observation,balances:[1]}),/PARTITION_PAYLOAD_INVALID/);
    await assert.rejects(record(shard(1),{...observation,data_io:{...dataIo,id:'foreign'}}),/PARTITION_DATA_IO_INVALID/);
    await assert.rejects(record(shard(1),input({age:-10})),/PARTITION_PAYLOAD_INVALID/);
    await setRole('service_role');
  });

  await t.test('mixed mode requires both Vercel and the active Node partition',async()=>{
    await assign(12,shard(1));
    assert.equal((await live()).state,'MISSING');
    assert.deepEqual((await live()).partitions.map(p=>p.source),['NODE_COORDINATOR','VERCEL']);
    assert.equal((await observe()).transitions,1);
    assert.equal((await observe()).delivery_pending,true);
    assert.equal(await countOpen(),1);
    await delay(5);
    await sample(shard(1));
    assert.equal((await live()).state,'OK');
    await observe();
    assert.equal(await countOpen(),1,'A receipt from before opening cannot resolve an existing shared episode');
    await delay(5);
    await legacy(execJob);
    await observe();
    assert.equal(await countOpen(),0);
    await setRole('postgres');
    await query('delete from coinops.operational_job_audits where job_name=$1',[execJob]);
    await setRole('service_role');
    assert.equal((await live()).state,'WARMING_UP','The legacy route keeps its original startup anchor');
    await legacy(execJob,421);
    assert.equal((await live()).state,'MISSING');
    assert.deepEqual((await health()).jobs.filter(job=>job.job_name!==execJob),old.jobs.filter(job=>job.job_name!==execJob));
  });

  await t.test('all Node partitions must report; backdated retry cannot mask a stale peer',async()=>{
    await assign(22,shard(2));
    assert.equal((await live()).state,'MISSING');
    const value=await sample(shard(2),{age:200,rss_bytes:2000000,report_counts:{OK:1},error_codes:[],data_io:dataIo});
    assert.equal((await live()).state,'MISSING');
    await machine(shard(2));
    const reply=await record(shard(2),value);
    assert.equal(reply.status,'REPLAYED');
    assert.equal((await record(shard(2),value)).recorded_at,reply.recorded_at);
    await assert.rejects(record(shard(2),{...value,engine_count:2}),/PARTITION_REPLAY_MISMATCH/);
    await setRole('service_role');
    assert.equal((await live()).state,'MISSING');
    const aggregates=await scalar('select data_io result from coinops.coordinator_partition_checks where invocation_id=$1',[value.invocation_id]);
    assert.deepEqual(aggregates,dataIo);
    assert.equal((await observe()).transitions,1);
    assert.equal((await observe()).delivery_pending,true);
    await delay(5);
    await sample(shard(2));
    assert.equal((await live()).state,'OK');
    assert.deepEqual((await live()).partitions.map(p=>p.shard_id),[shard(1),shard(2)]);
    await observe();
    assert.equal(await countOpen(),1);
    await delay(5);
    await sample(shard(1));
    await observe();
    assert.equal(await countOpen(),0);
  });

  await t.test('root failure, latency threshold and coverage are isolated per shard',async()=>{
    await clearChecks(shard(2));
    await sample(shard(2),{age:130,outcome:'FAILED',engines:null});
    await sample(shard(2),{age:65,outcome:'FAILED',engines:null});
    assert.equal((await live()).state,'OK');
    await sample(shard(2),{outcome:'FAILED',engines:null});
    assert.equal((await live()).state,'ROOT_FAILURE');
    assert.equal((await live()).partitions[0].state,'OK');
    await clearChecks(shard(2));
    for (const age of [120,60,0]) await sample(shard(2),{age,duration:216000});
    assert.equal((await live()).state,'SLOW');
    await sample(shard(2),{engines:0});
    assert.equal((await live()).state,'UNKNOWN');
  });

  await t.test('source transition starts grace once; independent diagnostics leave engine orders and other jobs intact',async()=>{
    await setRole('postgres');
    const before = await scalar('select assigned_at result from coinops.live_coordinator_authorities where shard_id=$1',[shard(1)]);
    await query('update coinops.live_coordinator_authorities set updated_at=clock_timestamp() where shard_id=$1',[shard(1)]);
    assert.deepEqual(await scalar('select assigned_at result from coinops.live_coordinator_authorities where shard_id=$1',[shard(1)]),before);
    await clearChecks(shard(2));
    await setRole('postgres');
    await query("update coinops.live_coordinator_authorities set assigned_source='VERCEL' where shard_id=$1",[shard(2)]);
    await query("update coinops.live_coordinator_authorities set assigned_source='NODE_COORDINATOR' where shard_id=$1",[shard(2)]);
    await setRole('service_role');
    assert.equal((await live()).state,'WARMING_UP');
    assert.equal(await scalar("select count(*)::int result from coinops.robot_v1_live_orders where status='NEW'"),3);
    assert.deepEqual((await health()).jobs.filter(job=>job.job_name!==execJob),old.jobs.filter(job=>job.job_name!==execJob));
  });

  await t.test('admin batch report selects scalar metadata and denies client, writer and foreign engine scopes',async()=>{
    await setRole('postgres');
    await db.exec(`alter table coinops.operators add column product_id uuid not null default '${uuid(2)}';
      alter table coinops.trading_engines add column base_asset text not null default 'SOL';`);
    await db.exec(migration('20261205200208_coinops_coordinator_authority_report.sql'));
    await setRole('service_role');
    const read = (engineIds=[uuid(12),uuid(22)],requestTenant=tenant) => scalar(
      'select coinops.read_coordinator_authority_report($1,$2,$3,$4,$5) result',
      [requestTenant,uuid(2),uuid(5),uuid(3),engineIds]);
    const result = await read();
    assert.deepEqual(result.map(row=>row.trading_engine_id),[uuid(12),uuid(22)]);
    assert.equal(result[0].authority_assigned_source,'NODE_COORDINATOR');
    assert.equal(result[0].authority_generation,0);
    assert.equal(result[0].partition_state,'OK');
    assert.ok(!Object.keys(result[0]).some(key=>/handle|owner_id|sha256|hash|secret/.test(key)));
    await assert.rejects(read([uuid(12),uuid(12)]),/SCOPE_DENIED/);
    await assert.rejects(read([uuid(90)]),/SCOPE_DENIED/);
    await assert.rejects(read([uuid(12)],uuid(90)),/SCOPE_DENIED/);
    await setRole('authenticated');
    await assert.rejects(read(),/permission denied/);
    await machine(shard(1));
    await assert.rejects(read(),/permission denied/);
  });
});
