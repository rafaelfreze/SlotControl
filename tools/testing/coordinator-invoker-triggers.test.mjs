import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';

const requireFixture=createRequire(new URL('./account-pause-sql/package.json',import.meta.url));
const {PGlite}=requireFixture('@electric-sql/pglite');
const load=name=>readFileSync(new URL('../../'+name,import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const handle='a'.repeat(64);

async function setup(){
 const db=new PGlite();
 try{
  await db.exec(`create schema coinops;create schema private;create schema auth;
   create role anon;create role authenticated;create role service_role bypassrls;create role authenticator noinherit;
   grant usage on schema coinops to anon,authenticated,service_role;
   create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
   create table auth.users(id uuid primary key,role text,aud text,raw_app_meta_data jsonb,raw_user_meta_data jsonb,
    email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
   create table public.products(id uuid primary key,code text);insert into public.products values('${id(2)}','coinops');
   create table coinops.viewer_access(user_id uuid);
   create function auth.uid() returns uuid language sql stable as $$select (current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid$$;
   create function auth.role() returns text language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),current_setting('request.jwt.claims',true)::jsonb->>'role')$$;
   create function auth.jwt() returns jsonb language sql stable as $$select current_setting('request.jwt.claims',true)::jsonb$$;`);
  await db.exec(load('tools/testing/coordinator-data-schema.fixture.sql'));
  await db.exec(load('supabase/migrations/20261205191004_coinops_live_coordinator_authority.sql'));
  await db.exec(load('supabase/migrations/20261205192143_coinops_restricted_coordinator_data_access.sql'));
  await db.exec(`insert into coinops.executor_shards(id,enabled,egress_ipv4) values('executor-01',true,'192.0.2.1'),('executor-02',true,'192.0.2.2');
   insert into coinops.operators(id,product_id,tenant_id,user_id,status) values('${id(3)}','${id(2)}','${id(1)}','${id(4)}','ACTIVE');
   insert into coinops.exchange_accounts(id,operator_id,status,is_legacy_default) values('${id(5)}','${id(3)}','ACTIVE',true);
   insert into coinops.trading_engines(id,operator_id,exchange_account_id,executor_shard_id,environment,quote_asset,symbol,base_asset,status,slot_count,legacy_compatible,config,strategy_config_pending) values
    ('${id(12)}','${id(3)}','${id(5)}','executor-01','REAL','BRL','SOLBRL','SOL','ACTIVE',25,false,'{}',false),
    ('${id(22)}','${id(3)}','${id(5)}','executor-02','REAL','BRL','SOLBRL','SOL','ACTIVE',25,false,'{}',false);
   insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,lease_owner,lease_until,product_id,operator_id,exchange_account_id,user_id,quote_asset,symbol,asset,slot_count,config_snapshot)
    select case id when '${id(12)}' then '${id(11)}'::uuid else '${id(21)}'::uuid end,'${id(1)}',id,'ACTIVE','${id(70)}',now()+interval '1 hour','${id(2)}',operator_id,exchange_account_id,'${id(4)}','BRL','SOLBRL','SOL',25,'{}' from coinops.trading_engines;
   insert into coinops.robot_v1_live_preparations(id,trading_engine_id,tenant_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,asset,symbol,slot_count,monthly_target,config_version,kill_switch,slot_goal_policy)
    select case id when '${id(12)}' then '${id(16)}'::uuid else '${id(26)}'::uuid end,id,'${id(1)}','${id(2)}','${id(4)}',operator_id,exchange_account_id,'BRL','SOL','SOLBRL',25,2,1,false,
     '{"policy":"CUMULATIVE_LIFETIME_V1","schedule":[{"effective_period":"2026-10","monthly_target":2}]}' from coinops.trading_engines;
   insert into coinops.robot_v1_live_slots(id,run_id,trading_engine_id,tenant_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,slot_number,entry_state,operation_sequence,operational_rank)
    select case id when '${id(11)}' then '${id(13)}'::uuid else '${id(23)}'::uuid end,id,trading_engine_id,tenant_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,1,'PLANNED',1,1 from coinops.robot_v1_live_runs;
   insert into coinops.robot_v1_live_orders(id,run_id,slot_id,trading_engine_id,tenant_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,slot_number,side,purpose,status,operation_sequence)
    values('${id(14)}','${id(11)}','${id(13)}','${id(12)}','${id(1)}','${id(2)}','${id(4)}','${id(3)}','${id(5)}','BRL',1,'BUY','ENTRY','NEW',1);
   insert into coinops.robot_v1_ath_profiles(id,tenant_id,trading_engine_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,environment,asset,config_version)
    values('${id(60)}','${id(1)}','${id(12)}','${id(2)}','${id(4)}','${id(3)}','${id(5)}','BRL','REAL','SOL',1);
   alter table coinops.robot_v1_strategy_decisions add unique(trading_engine_id,decision_id);
   alter table coinops.robot_v1_live_events add unique(run_id,event_key);
   alter table coinops.robot_v1_ath_events add unique(profile_id,event_key);
   insert into private.coordinator_principals(auth_uid,kind,tenant_id,shard_id,status) values('${id(40)}','COORDINATOR','${id(1)}','executor-01','ACTIVE');
   insert into auth.sessions(id,user_id) values('${id(41)}','${id(40)}');
   insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state,generation,run_id,owner_id,expires_at,barrier_acked_at,handle_sha256)
    select trading_engine_id,tenant_id,'executor-01','NODE_COORDINATOR','ACTIVE',1,id,lease_owner,lease_until,now(),sha256(decode('${handle}','hex')) from coinops.robot_v1_live_runs where id='${id(11)}';`);
  // Execute the real INVOKER bodies and their actual BEFORE/AFTER identity,
  // authority and refresh triggers; no authorization/trigger stub is installed.
  await db.exec(load('tools/testing/coordinator-live-invoker-triggers.fixture.sql'));
  return db;
 }catch(error){await db.close();throw error;}
}
async function login(db,patch={}){
 await db.exec('reset role');
 const scope=(await db.query(`select private.coinops_coordinator_payload(a) as a from coinops.live_coordinator_authorities a where trading_engine_id='${id(12)}'`)).rows[0].a;
 const claims={iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',aud:'authenticated',sub:id(40),session_id:id(41),role:'coinops_coordinator_writer',exp:Math.floor(Date.now()/1000)+3600,
  app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(1),shard_id:'executor-01',environment:'REAL',protocol:1}}};
 await db.query(`select set_config('request.jwt.claims',$1,false),set_config('request.jwt.claim.role','',false),set_config('request.headers',$2,false),set_config('request.method','POST',false)`,
  [JSON.stringify(claims),JSON.stringify({'x-coinops-coordinator-authority':JSON.stringify(scope),'x-coinops-coordinator-handle':handle,...patch})]);
 await db.exec('set role coinops_coordinator_writer');
}
const admin=async(db,sql)=>{await db.exec('reset role');return (await db.query(sql)).rows;};

test('direct financial DML runs the real catalog triggers under restricted writer privileges',async t=>{
 const db=await setup();
 try{
  await t.test('baseline preparation mutation reproduces the actual nested audit INSERT denial atomically',async()=>{
   await login(db);
   await assert.rejects(db.query(`update coinops.robot_v1_live_preparations set monthly_target=3,updated_at=now() where id='${id(16)}' returning id`),/permission denied for table robot_v1_live_preparation_events/);
   assert.equal((await admin(db,`select monthly_target from coinops.robot_v1_live_preparations where id='${id(16)}'`))[0].monthly_target,2);
   assert.equal((await admin(db,'select count(*)::int as n from coinops.robot_v1_live_preparation_events'))[0].n,0);
  });
  await t.test('fresh decision INSERT, idempotent replay, dispatch and completion preserve original intent',async()=>{
   await login(db);
   const insert=`insert into coinops.robot_v1_strategy_decisions(product_id,tenant_id,user_id,environment,asset,decision_id,strategy_version,cycle_id,slot_id,operation_id,operation_sequence,action_type,target_price,target_notional,priority,reason,expected_next_state,operator_id,exchange_account_id,trading_engine_id)
    values('${id(2)}','${id(1)}','${id(4)}','REAL','SOL','fixture-new-decision','fixture-v1','${id(11)}','${id(13)}','fixture-op',1,'PLACE_BUY',97,10,1,'FIXTURE','{}','${id(3)}','${id(5)}','${id(12)}') on conflict(trading_engine_id,decision_id) do nothing`;
   await db.exec(insert);await db.exec(insert);
   await db.exec(`update coinops.robot_v1_strategy_decisions set result='DISPATCHED',dispatched_at=now() where decision_id='fixture-new-decision';
    update coinops.robot_v1_strategy_decisions set result='COMPLETED',completed_at=now(),exchange_ack_at=now(),observed_next_state='{"fixture":true}' where decision_id='fixture-new-decision';`);
   const rows=await db.query(`select decision_id,quote_asset,target_notional,result from coinops.robot_v1_strategy_decisions where decision_id='fixture-new-decision'`);
   assert.equal(rows.rows.length,1);assert.equal(rows.rows[0].quote_asset,'BRL');assert.equal(rows.rows[0].result,'COMPLETED');assert.equal(Number(rows.rows[0].target_notional),10);
  });
  await t.test('BUY submission guard, slot planning and immutable event run identity/topology checks',async()=>{
   await login(db);
   await db.exec(`update coinops.robot_v1_live_orders set submission_guarded_at=now() where id='${id(14)}';
    update coinops.robot_v1_live_slots set entry_state='ARMED',target_buy_price=97 where id='${id(13)}';
    insert into coinops.robot_v1_live_events(run_id,product_id,tenant_id,user_id,event_key,event_type,slot_number,details,operator_id,exchange_account_id,trading_engine_id,quote_asset)
    values('${id(11)}','${id(2)}','${id(1)}','${id(4)}','fixture-once','FIXTURE',1,'{}','${id(3)}','${id(5)}','${id(12)}','BRL');`);
   await assert.rejects(db.exec(`update coinops.robot_v1_live_orders set submission_guarded_at=null where id='${id(14)}'`),/SUBMISSION_GUARD_IMMUTABLE/);
   await assert.rejects(db.exec(`update coinops.robot_v1_live_slots set operational_rank=26 where id='${id(13)}'`),/PHYSICAL_SLOT_OUT_OF_RANGE/);
  });
  await t.test('ATH prospective config audit executes its real nested event INSERT without a privilege bypass',async()=>{
   await login(db);
   await db.exec(`update coinops.robot_v1_ath_profiles set next_config_version=2,next_gain_rate=0.055,next_normal_spacing_rate=0.03,next_post_ath_spacing_rate=0.03 where id='${id(60)}'`);
   const events=await db.query(`select event_type,quote_asset,details from coinops.robot_v1_ath_events where profile_id='${id(60)}'`);
   assert.equal(events.rows.length,1);assert.equal(events.rows[0].event_type,'STRATEGY_CONFIG_SAVED');assert.equal(events.rows[0].quote_asset,'BRL');
  });
  if(process.env.COINOPS_TRIGGER_AUDIT_BASELINE_ONLY==='1')return;
  const migrations=readdirSync(new URL('../../supabase/migrations/',import.meta.url)).filter(n=>n.endsWith('_coinops_coordinator_preparation_trigger_audit.sql'));
  assert.equal(migrations.length,1,'Exactly one reviewed additive audit-trigger correction is required');
  await db.exec('reset role');await db.exec(load('supabase/migrations/'+migrations[0]));
  await t.test('scoped trigger permits monthly update while retaining the exact immutable audit payload',async()=>{
   await login(db);await db.exec(`update coinops.robot_v1_live_preparations set monthly_target=3,updated_at=now() where id='${id(16)}'`);
   const [event]=await admin(db,`select * from coinops.robot_v1_live_preparation_events`);
   const [prep]=await admin(db,`select to_jsonb(p)-'created_at'-'updated_at' as snapshot from coinops.robot_v1_live_preparations p where id='${id(16)}'`);
   assert.equal(event.event_type,'UPDATED');assert.deepEqual(event.snapshot,prep.snapshot);
   assert.equal(event.trading_engine_id,id(12));assert.equal(event.tenant_id,id(1));assert.equal(event.product_id,id(2));assert.equal(event.user_id,id(4));assert.equal(event.quote_asset,'BRL');
   assert.ok(event.snapshot.slot_goal_policy.schedule.some(item=>item.monthly_target===3));
  });
  await t.test('audit elevation never grants direct fact INSERT/UPDATE, private USAGE or cross-engine writes',async()=>{
   await login(db);
   await assert.rejects(db.exec(`insert into coinops.robot_v1_live_preparation_events(event_type) values('FORGED')`),/permission denied/);
   await assert.rejects(db.exec(`update coinops.robot_v1_live_preparation_events set event_type='FORGED'`),/permission denied/);
   assert.equal((await db.query(`update coinops.robot_v1_live_preparations set kill_switch=true where id='${id(26)}' returning id`)).rows.length,0);
   assert.equal((await admin(db,`select has_schema_privilege('coinops_coordinator_writer','private','USAGE') as allowed`))[0].allowed,false);
  });
  await t.test('lost authority rejects before audit and preserves the prior financial snapshot',async()=>{
   await login(db,{'x-coinops-coordinator-handle':'b'.repeat(64)});
   await assert.rejects(db.exec(`update coinops.robot_v1_live_preparations set kill_switch=true where id='${id(16)}'`),/WRITE_AUTHORITY_LOST/);
   const rows=await admin(db,`select count(*)::int as n from coinops.robot_v1_live_preparation_events`);assert.equal(rows[0].n,1);
   assert.equal((await admin(db,`select kill_switch from coinops.robot_v1_live_preparations where id='${id(16)}'`))[0].kill_switch,false);
  });
  await t.test('canonical owner-executed capital mutation keeps original writer proof while legacy Auth role is scoped',async()=>{
   await db.exec(`reset role;
    create function coinops.fixture_canonical_preparation_mutation(p_run uuid) returns void language plpgsql security definer set search_path='' as $$
    declare previous text:=current_setting('request.jwt.claim.role',true);begin
     perform private.coordinator_assert_rpc_scope(p_run=>p_run);
     perform set_config('request.jwt.claim.role','service_role',true);
     update coinops.robot_v1_live_preparations set configured_live_capital_brl=100
      where trading_engine_id=(select trading_engine_id from coinops.robot_v1_live_runs where id=p_run);
     perform set_config('request.jwt.claim.role',coalesce(previous,''),true);
    end;$$;
    revoke all on function coinops.fixture_canonical_preparation_mutation(uuid) from public;
    grant execute on function coinops.fixture_canonical_preparation_mutation(uuid) to coinops_coordinator_writer;`);
   await login(db);await db.query(`select coinops.fixture_canonical_preparation_mutation('${id(11)}')`);
   assert.equal((await db.query(`select current_setting('request.jwt.claim.role') as role`)).rows[0].role,'');
   const rows=await admin(db,`select snapshot from coinops.robot_v1_live_preparation_events order by observed_at`);
   assert.equal(rows.length,2);assert.equal(Number(rows[1].snapshot.configured_live_capital_brl),100);
   assert.equal(rows[1].snapshot.trading_engine_id,id(12));
  });
 }finally{await db.close();}
});
