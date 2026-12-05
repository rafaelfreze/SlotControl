import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const requireFixture=createRequire(new URL('./account-pause-sql/package.json',import.meta.url));
const {PGlite}=process.env.PGLITE_MODULE_PATH?createRequire(import.meta.url)(process.env.PGLITE_MODULE_PATH):requireFixture('@electric-sql/pglite');
const load=name=>readFileSync(new URL('../../'+name,import.meta.url),'utf8');
const scoped=load('supabase/migrations/20261205192143_coinops_restricted_coordinator_data_access.sql');
const sourceView=load('supabase/migrations/20260924141913_add_multi_account_operator_engine_isolation.sql')
 .match(/create or replace view coinops\.robot_v1_slot_gain_totals with\(security_invoker=true\) as[\s\S]*?;/)[0];
const prefix=load('supabase/migrations/20261004125202_add_same_symbol_engine_provisioning.sql')
 .match(/create function private\.coinops_order_owner_prefix\([\s\S]*?\$\$;/)[0];
const migration=load('supabase/migrations/20261205220852_coinops_coordinator_nested_read_dependencies.sql');
const schema=readFileSync(new URL('./coordinator-data-schema.fixture.sql',import.meta.url),'utf8');
const monthly=schema.match(/create table coinops\.robot_v1_monthly_slot_gains \([\s\S]*?force row level security;/i)[0];
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const exactFunction=name=>scoped.match(new RegExp('create function private\\.'+name+'\\([\\s\\S]*?\\$\\$;'))[0];

async function fixture(){
 const db=new PGlite();
 await db.exec(`create schema coinops;create schema private;create schema auth;
  create role anon;create role authenticated;create role service_role bypassrls;
  create role coinops_coordinator_writer nologin noinherit nobypassrls;create role coinops_executor_fence nologin noinherit nobypassrls;
  grant usage on schema coinops to coinops_coordinator_writer,service_role;
  revoke all on schema private from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
  create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
  create function auth.uid() returns uuid language sql stable as $$select(current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid$$;
  create table coinops.executor_shards(id text primary key,enabled boolean);
  create table private.coordinator_principals(auth_uid uuid,kind text,tenant_id uuid,shard_id text,environment text,status text);
  insert into coinops.executor_shards values('executor-01',true);
  insert into private.coordinator_principals values('${id(40)}','COORDINATOR','${id(1)}','executor-01','REAL','ACTIVE');
  insert into auth.sessions values('${id(41)}','${id(40)}');`);
 await db.exec(exactFunction('assert_live_coordinator_auth_principal'));
 await db.exec(exactFunction('coordinator_request_principal'));
 await db.exec(`revoke all on function private.assert_live_coordinator_auth_principal(text,uuid,text),private.coordinator_request_principal() from public;
  grant execute on function private.coordinator_request_principal() to coinops_coordinator_writer;`);
 await db.exec(monthly);await db.exec(sourceView);await db.exec(prefix);
 await db.exec(`revoke all on function private.coinops_order_owner_prefix(uuid,uuid,boolean,text) from public,anon,authenticated;
  grant execute on function private.coinops_order_owner_prefix(uuid,uuid,boolean,text) to service_role;
  create view coinops.coordinator_slot_gain_totals with(security_barrier=true) as
   select g.* from coinops.robot_v1_slot_gain_totals g
   where g.tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid and g.environment='REAL';
  grant select on coinops.coordinator_slot_gain_totals to coinops_coordinator_writer;
  create table coinops.trading_engines(id uuid primary key,exchange_account_id uuid,legacy_compatible boolean,base_asset text,kill_switch boolean,
   order_owner_prefix text generated always as(private.coinops_order_owner_prefix(exchange_account_id,id,legacy_compatible,base_asset)) stored);
  create function private.fixture_before_engine() returns trigger language plpgsql as $$begin return new;end$$;
  create trigger fixture_before before update on coinops.trading_engines for each row execute function private.fixture_before_engine();
  insert into coinops.trading_engines(id,exchange_account_id,legacy_compatible,base_asset,kill_switch) values('${id(12)}','${id(5)}',false,'BTC',false);
  grant select(id,kill_switch,order_owner_prefix),update(kill_switch) on coinops.trading_engines to coinops_coordinator_writer;
  insert into coinops.robot_v1_monthly_slot_gains(environment,source_id,product_id,tenant_id,user_id,asset,slot_number,physical_slot_id,gain_units,period_key,evidence_basis,operator_id,exchange_account_id,trading_engine_id,quote_asset) values
   ('REAL','${id(101)}','${id(2)}','${id(1)}','${id(4)}','BTC',1,'own',2,to_char(now() at time zone 'America/Campo_Grande','YYYY-MM'),'REAL_EXCHANGE_FILL','${id(3)}','${id(5)}','${id(12)}','BRL'),
   ('REAL','${id(102)}','${id(2)}','${id(30)}','${id(34)}','BTC',1,'foreign',99,to_char(now() at time zone 'America/Campo_Grande','YYYY-MM'),'REAL_EXCHANGE_FILL','${id(33)}','${id(35)}','${id(32)}','BRL'),
   ('TESTNET','${id(103)}','${id(2)}','${id(1)}','${id(4)}','BTC',1,'testnet',88,to_char(now() at time zone 'America/Campo_Grande','YYYY-MM'),'TESTNET_EXCHANGE_FILL','${id(3)}','${id(5)}','${id(12)}','BRL');`);
 return db;
}
async function login(db,patch={}){
 await db.exec('reset role');
 const claims={role:'coinops_coordinator_writer',sub:id(40),session_id:id(41),aud:'authenticated',
  iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',exp:Math.floor(Date.now()/1000)+3600,
  app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(1),shard_id:'executor-01',environment:'REAL',protocol:1}},...patch};
 await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify(claims)]);
 await db.exec('set role coinops_coordinator_writer');
}

test('actual security_invoker gains and generated prefix dependencies reproduce both permission failures, then pass without base grants',async t=>{
 const db=await fixture();
 try{
  await login(db);
  await t.test('old nested view and generated column reproduce the canary permission errors',async()=>{
   await assert.rejects(db.query('select * from coinops.coordinator_slot_gain_totals'),/permission denied for table robot_v1_monthly_slot_gains/);
   await assert.rejects(db.query(`update coinops.trading_engines set kill_switch=true where id='${id(12)}' returning id`),/permission denied for function coinops_order_owner_prefix/);
  });
  await db.exec('reset role');await db.exec(migration);await login(db);
  await t.test('validated principal reads identical canonical own-tenant REAL totals in read-only transaction',async()=>{
   await db.exec('begin read only');
   const read=(await db.query('select physical_slot_id,lifetime_gain_count,monthly_gain_count from coinops.coordinator_slot_gain_totals')).rows;
   assert.deepEqual(read,[{physical_slot_id:'own',lifetime_gain_count:2,monthly_gain_count:2}]);await db.exec('commit');
   await db.exec('reset role');const original=(await db.query(`select * from coinops.robot_v1_slot_gain_totals where tenant_id='${id(1)}' and environment='REAL'`)).rows;
   await login(db);assert.deepEqual((await db.query('select * from coinops.coordinator_slot_gain_totals')).rows,original);
  });
  await t.test('generated hash remains unchanged for a permitted gate update; no identity mutation grant appears',async()=>{
   const before=(await db.query(`select order_owner_prefix from coinops.trading_engines where id='${id(12)}'`)).rows[0];
   assert.equal((await db.query(`update coinops.trading_engines set kill_switch=true where id='${id(12)}' returning id`)).rows.length,1);
   assert.deepEqual((await db.query(`select order_owner_prefix from coinops.trading_engines where id='${id(12)}'`)).rows[0],before);
   await assert.rejects(db.query(`update coinops.trading_engines set exchange_account_id='${id(6)}'`),/permission denied/);
  });
  await t.test('immutable gain facts, other roles and private namespace remain inaccessible',async()=>{
   await assert.rejects(db.query('select * from coinops.robot_v1_monthly_slot_gains'),/permission denied/);
   await assert.rejects(db.query("select private.coinops_order_owner_prefix(null,null,false,'BTC')"),/permission denied for schema private/);
   await db.exec('reset role');
   const grants=(await db.query(`select has_table_privilege('coinops_coordinator_writer','coinops.robot_v1_monthly_slot_gains','SELECT') gains,
    has_schema_privilege('coinops_coordinator_writer','private','USAGE') private_usage,
    has_function_privilege('coinops_executor_fence','private.coordinator_read_slot_gain_totals()','EXECUTE') fence,
    has_function_privilege('anon','private.coordinator_read_slot_gain_totals()','EXECUTE') anon`)).rows[0];
   assert.ok(Object.values(grants).every(value=>value===false));
  });
  await t.test('disabled principal, expired session and wrong tenant metadata cannot reuse the safe view',async()=>{
   await db.exec('reset role');await db.exec("update private.coordinator_principals set status='DISABLED'");await login(db);
   await assert.rejects(db.query('select * from coinops.coordinator_slot_gain_totals'),/PRINCIPAL_DENIED/);
   await db.exec('reset role');await db.exec("update private.coordinator_principals set status='ACTIVE';update auth.sessions set not_after=now()-interval '1 second'");await login(db);
   await assert.rejects(db.query('select * from coinops.coordinator_slot_gain_totals'),/PRINCIPAL_DENIED/);
   await db.exec('reset role');await db.exec('update auth.sessions set not_after=null');
   await login(db,{app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(30),shard_id:'executor-01',environment:'REAL',protocol:1}}});
   await assert.rejects(db.query('select * from coinops.coordinator_slot_gain_totals'),/PRINCIPAL_DENIED/);
  });
 }finally{await db.close();}
});
