import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const requireFixture=createRequire(new URL('./account-pause-sql/package.json',import.meta.url));
const {PGlite}=process.env.PGLITE_MODULE_PATH?createRequire(import.meta.url)(process.env.PGLITE_MODULE_PATH):requireFixture('@electric-sql/pglite');
const load=name=>readFileSync(new URL('../../'+name,import.meta.url),'utf8');
const authority=load('supabase/migrations/20261205191004_coinops_live_coordinator_authority.sql');
const scoped=load('supabase/migrations/20261205192143_coinops_restricted_coordinator_data_access.sql');
const migration=load('supabase/migrations/20261205223501_coinops_coordinator_alert_upsert_identity.sql');
const schema=readFileSync(new URL('./coordinator-data-schema.fixture.sql',import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const handle='a'.repeat(64),first='2026-12-05T22:30:00.000Z';
const identity={product_id:id(2),tenant_id:id(1),user_id:id(4),operator_id:id(3),exchange_account_id:id(5),
 trading_engine_id:id(12),quote_asset:'BRL',asset:'BTC',alert_key:'LIVE_RUN:fixture:TRANSIENT_EXECUTOR_READ'};
const row=()=>({...identity,severity:'WARNING',code:'COINOPS_LIVE_TRANSIENT_LEDGER_READ',details:{fixture:true,run_id:id(11)},
 first_seen_at:first,last_seen_at:'2026-12-05T22:31:00.000Z',resolved_at:null});
// The exact semantics of PostgREST resolution=merge-duplicates: every supplied
// JSON key is repeated in UPDATE, including all immutable identity fields.
async function upsert(db,payload){
 const keys=Object.keys(payload),values=keys.map(key=>key==='details'?JSON.stringify(payload[key]):payload[key]);
 return db.query(`insert into coinops.robot_v1_live_alerts(${keys.join(',')}) values(${keys.map((_,i)=>'$'+(i+1)).join(',')})
  on conflict(trading_engine_id,alert_key) do update set ${keys.map(key=>`${key}=excluded.${key}`).join(',')}
  returning id,first_seen_at,last_seen_at,severity,code`,values);
}
async function fixture(){
 const db=new PGlite();
 await db.exec(`create schema coinops;create schema private;create schema auth;
  create role anon;create role authenticated;create role service_role bypassrls;create role authenticator noinherit;
  grant usage on schema coinops to anon,authenticated,service_role;
  create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
  create table auth.users(id uuid primary key,role text,aud text,raw_app_meta_data jsonb,raw_user_meta_data jsonb,
   email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
  create table public.products(id uuid primary key,code text);insert into public.products values('${id(2)}','coinops');
  create table coinops.viewer_access(user_id uuid);
  create function auth.uid() returns uuid language sql stable as $$select(current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid$$;
  create function auth.role() returns text language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),current_setting('request.jwt.claims',true)::jsonb->>'role')$$;`);
 await db.exec(schema);await db.exec(authority);await db.exec(scoped);
 await db.exec(`insert into coinops.executor_shards(id,enabled,egress_ipv4) values('executor-01',true,'192.0.2.1'),('executor-02',true,'192.0.2.2');
  insert into coinops.operators(id,product_id,tenant_id,user_id,status) values('${id(3)}','${id(2)}','${id(1)}','${id(4)}','ACTIVE');
  insert into coinops.exchange_accounts(id,operator_id,status) values('${id(5)}','${id(3)}','ACTIVE');
  insert into coinops.trading_engines(id,operator_id,exchange_account_id,executor_shard_id,environment,quote_asset,symbol,status) values
   ('${id(12)}','${id(3)}','${id(5)}','executor-01','REAL','BRL','BTCBRL','ACTIVE'),
   ('${id(22)}','${id(3)}','${id(5)}','executor-02','REAL','BRL','BTCBRL','ACTIVE');
  insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,lease_owner,lease_until,product_id,operator_id,exchange_account_id,user_id,quote_asset,symbol) values
   ('${id(11)}','${id(1)}','${id(12)}','ACTIVE','${id(70)}',now()+interval '3 minutes','${id(2)}','${id(3)}','${id(5)}','${id(4)}','BRL','BTCBRL');
  insert into private.coordinator_principals(auth_uid,kind,tenant_id,shard_id,status) values('${id(40)}','COORDINATOR','${id(1)}','executor-01','ACTIVE');
  insert into auth.sessions(id,user_id) values('${id(41)}','${id(40)}');
  insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state,generation,run_id,owner_id,expires_at,barrier_acked_at,handle_sha256)
   select trading_engine_id,tenant_id,'executor-01','NODE_COORDINATOR','ACTIVE',1,id,lease_owner,lease_until,now(),sha256(decode('${handle}','hex'))
   from coinops.robot_v1_live_runs;
  alter table coinops.robot_v1_live_alerts add unique(trading_engine_id,alert_key);
  create policy fixture_public_policy on coinops.robot_v1_live_alerts for all to public using(true) with check(true);`);
 return db;
}
async function login(db,patch={}){
 await db.exec('reset role');
 const a=(await db.query('select private.coinops_coordinator_payload(a) a from coinops.live_coordinator_authorities a')).rows[0].a;
 const claims={role:'coinops_coordinator_writer',sub:id(40),session_id:id(41),aud:'authenticated',
  iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',exp:Math.floor(Date.now()/1000)+3600,
  app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(1),shard_id:'executor-01',environment:'REAL',protocol:1}}};
 await db.query("select set_config('request.jwt.claims',$1,false),set_config('request.headers',$2,false)",[
  JSON.stringify(claims),JSON.stringify({'x-coinops-coordinator-authority':JSON.stringify({...a,...patch}),
   'x-coinops-coordinator-handle':handle})]);
 await db.exec('set role coinops_coordinator_writer');
}

test('PostgREST alert merge preserves immutable ownership, first_seen age and generation fencing',async t=>{
 const db=await fixture();
 try{
  await login(db);
  await t.test('exact current transient UPSERT fails ACL before the migration, even on first insert',async()=>{
   await assert.rejects(upsert(db,row()),/permission denied for table robot_v1_live_alerts/);
  });
  await db.exec('reset role');await db.exec(migration);await login(db);
  await t.test('insert and repeat merge use one alert and preserve first_seen through later observation and critical escalation',async()=>{
   const original=(await upsert(db,row())).rows[0];
   const second=(await upsert(db,{...row(),last_seen_at:'2026-12-05T22:32:00.000Z'})).rows[0];
   assert.equal(second.id,original.id);assert.equal(new Date(second.first_seen_at).toISOString(),first);
   assert.equal((await db.query('select count(*)::int n from coinops.robot_v1_live_alerts')).rows[0].n,1);
   const critical=row();delete critical.first_seen_at;
   const escalated=(await upsert(db,{...critical,severity:'CRITICAL',code:'COINOPS_LIVE_LEDGER_READ_STALE'})).rows[0];
   assert.equal(escalated.id,original.id);assert.equal(new Date(escalated.first_seen_at).toISOString(),first);
   assert.equal(escalated.severity,'CRITICAL');
  });
  await t.test('every repeated identity field is immutable on UPDATE despite newly required column privileges',async()=>{
   for(const key of Object.keys(identity)){
    const value=key==='asset'?'SOL':key==='quote_asset'?'USDT':key==='alert_key'?'retarget':id(90);
    await assert.rejects(db.query(`update coinops.robot_v1_live_alerts set ${key}=$1 where alert_key=$2`,[value,identity.alert_key]),
     /IDENTITY_IMMUTABLE|WRITE_AUTHORITY|row-level security/);
   }
   await assert.rejects(db.query(`update coinops.robot_v1_live_alerts set id='${id(99)}'`),/permission denied/);
   await assert.rejects(db.query('delete from coinops.robot_v1_live_alerts'),/permission denied/);
  });
  await t.test('spoofed conflict identity, sibling engine, stale generation and disabled principal stay closed',async()=>{
   await assert.rejects(upsert(db,{...row(),user_id:id(90)}),/row-level security|IDENTITY_IMMUTABLE/);
   await assert.rejects(upsert(db,{...row(),trading_engine_id:id(22)}),/row-level security|WRITE_AUTHORITY/);
   await login(db,{generation:99});await assert.rejects(upsert(db,row()),/WRITE_AUTHORITY/);
   await db.exec('reset role');await db.exec("update private.coordinator_principals set status='DISABLED'");await login(db);
   await assert.rejects(upsert(db,row()),/PRINCIPAL_DENIED/);
  });
 }finally{await db.close();}
});
