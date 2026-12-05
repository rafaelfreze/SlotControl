import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';

const requireFixture=createRequire(new URL('./account-pause-sql/package.json',import.meta.url));
const {PGlite}=process.env.PGLITE_MODULE_PATH?createRequire(import.meta.url)(process.env.PGLITE_MODULE_PATH):requireFixture('@electric-sql/pglite');
const load=name=>readFileSync(new URL('../../'+name,import.meta.url),'utf8');
const authority=load('supabase/migrations/20261205191004_coinops_live_coordinator_authority.sql');
const migration=load('supabase/migrations/20261205192143_coinops_restricted_coordinator_data_access.sql');
const schema=readFileSync(new URL('./coordinator-data-schema.fixture.sql',import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const handles={12:'a'.repeat(64),22:'b'.repeat(64),32:'c'.repeat(64)};

async function canonicalStubs(db){
  // Signatures are the reviewed typed wrappers, never reflection in Production.
  for(const m of migration.matchAll(/create function coinops\.coordinator_(\w+)\(([^)]*)\)\s*returns ([^\n]+?) language plpgsql/gi)){
    const [,name,args,type]=m;
    if(['release_account_order_budget_probe','read_live_coordinator_assignment','partition_readiness'].includes(name))continue;
    const names=args.split(',').map(x=>x.trim().split(/\s+/)[0]);
    const json=`jsonb_build_object(${names.flatMap(n=>[`'${n}'`,n]).join(',')})`;
    let action=type==='void'?'return;':type==='jsonb'?`return jsonb_build_object('rpc','${name}','args',${json},'original_role',current_setting('request.jwt.claims')::jsonb->>'role');`
      :type==='boolean'?'return true;':type==='numeric'?'return 123;':type==='timestamptz'?'return clock_timestamp();'
      :`select * into v_result from ${type} limit 1;return v_result;`;
    if(name==='acquire_account_order_budget_probe')action=`insert into coinops.account_order_budget_probe_leases(exchange_account_id,operator_id,lease_owner,expires_at)
      values(p_account_id,p_operator_id,p_lease_owner,clock_timestamp()+interval '1 minute') on conflict(exchange_account_id)
      do update set lease_owner=excluded.lease_owner,expires_at=excluded.expires_at,operator_id=excluded.operator_id;return true;`;
    if(name==='record_account_order_budget_sample')action=`update coinops.account_order_budget_probe_leases set expires_at=clock_timestamp()
      where exchange_account_id=p_account_id and lease_owner=p_lease_owner;return found;`;
    const readonly=name.startsWith('read_');
    await db.exec(`create function coinops.${name}(${args}) returns ${type} language plpgsql ${readonly?'stable':'volatile'} security definer set search_path='' as $$
      ${type.startsWith('coinops.')?`declare v_result ${type};`:''}begin
      if auth.role()<>'service_role' then raise exception 'FIXTURE_CANONICAL_ROLE_REQUIRED';end if;
      ${names.includes('p_side')?`if p_side='THROW' then raise exception 'FIXTURE_CANONICAL_FAILURE';end if;`:''}
      ${readonly?'':`insert into private.fixture_rpc_calls values('${name}',${json});`}${action}end;$$;
      revoke all on function coinops.${name}(${args.split(',').map(x=>x.trim().split(/\s+/).slice(1).join(' ').replace(/ default .*/i,'')).join(',')})
      from public,anon,authenticated,coinops_coordinator_writer,coinops_executor_fence;`);
  }
}

async function setup(){
 const db=new PGlite();
 try{
 await db.exec(`create schema coinops;create schema private;create schema auth;create schema other_product;
  create role anon;create role authenticated;create role service_role bypassrls;create role authenticator noinherit;
  grant usage on schema coinops to anon,authenticated,service_role;
  create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
  create table auth.users(id uuid primary key,role text,aud text,raw_app_meta_data jsonb,raw_user_meta_data jsonb,
   email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
  create table public.products(id uuid primary key,code text);
  insert into public.products values('${id(2)}','coinops');
  create table coinops.viewer_access(user_id uuid);
  create function auth.uid() returns uuid language sql stable as $$select (current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid$$;
  create function auth.role() returns text language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),current_setting('request.jwt.claims',true)::jsonb->>'role')$$;
  create table other_product.sensitive(id uuid);
  create function other_product.public_secdef() returns int language sql security definer as $$select 1$$;
  create table private.fixture_rpc_calls(name text,args jsonb);`);
 await db.exec(schema);await db.exec(authority);await db.exec(migration);await canonicalStubs(db);
 await db.exec(`insert into coinops.executor_shards(id,enabled,egress_ipv4) values('executor-01',true,'192.0.2.1'),('executor-02',true,'192.0.2.2');
  insert into coinops.operators(id,product_id,tenant_id,user_id,status) values
   ('${id(3)}','${id(2)}','${id(1)}','${id(4)}','ACTIVE'),('${id(33)}','${id(2)}','${id(30)}','${id(34)}','ACTIVE');
  insert into coinops.exchange_accounts(id,operator_id,status) values('${id(5)}','${id(3)}','ACTIVE'),('${id(35)}','${id(33)}','ACTIVE');
  insert into coinops.account_executor_connections(operator_id,exchange_account_id,executor_shard_id,environment,credential_ref,status,validation_evidence) values
    ('${id(3)}','${id(5)}','executor-01','REAL','fixture-own','ACTIVE','{"fixture":"own"}'),
    ('${id(3)}','${id(5)}','executor-02','REAL','fixture-sibling','ACTIVE','{"fixture":"sibling"}'),
    ('${id(33)}','${id(35)}','executor-01','REAL','fixture-foreign','ACTIVE','{"fixture":"foreign"}');
  insert into coinops.trading_engines(id,operator_id,exchange_account_id,executor_shard_id,environment,quote_asset,symbol,status) values
   ('${id(12)}','${id(3)}','${id(5)}','executor-01','REAL','BRL','SOLBRL','ACTIVE'),
   ('${id(22)}','${id(3)}','${id(5)}','executor-02','REAL','BRL','SOLBRL','ACTIVE'),
   ('${id(32)}','${id(33)}','${id(35)}','executor-01','REAL','BRL','SOLBRL','ACTIVE');
  insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,lease_owner,lease_until,product_id,operator_id,exchange_account_id,user_id,quote_asset,symbol) values
   ('${id(11)}','${id(1)}','${id(12)}','ACTIVE','${id(70)}',now()+interval '1 hour','${id(2)}','${id(3)}','${id(5)}','${id(4)}','BRL','SOLBRL'),
   ('${id(21)}','${id(1)}','${id(22)}','ACTIVE','${id(71)}',now()+interval '1 hour','${id(2)}','${id(3)}','${id(5)}','${id(4)}','BRL','SOLBRL'),
   ('${id(31)}','${id(30)}','${id(32)}','ACTIVE','${id(72)}',now()+interval '1 hour','${id(2)}','${id(33)}','${id(35)}','${id(34)}','BRL','SOLBRL');
  insert into coinops.robot_v1_live_slots(id,run_id,tenant_id,trading_engine_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,entry_state) select
    case id when '${id(11)}' then '${id(13)}'::uuid when '${id(21)}' then '${id(23)}'::uuid else '${id(36)}'::uuid end,
    id,tenant_id,trading_engine_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,'PLANNED' from coinops.robot_v1_live_runs;
  insert into coinops.robot_v1_live_orders(id,run_id,tenant_id,trading_engine_id,status) select
    case id when '${id(11)}' then '${id(14)}'::uuid when '${id(21)}' then '${id(24)}'::uuid else '${id(37)}'::uuid end,
    id,tenant_id,trading_engine_id,'NEW' from coinops.robot_v1_live_runs;
  insert into coinops.fixture_gain_totals(tenant_id,environment,trading_engine_id,lifetime_gain_count) values
    ('${id(1)}','REAL','${id(12)}',2),('${id(30)}','REAL','${id(32)}',99),('${id(1)}','TESTNET','${id(12)}',88);
  insert into coinops.robot_v1_ath_profiles(id,tenant_id,trading_engine_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,environment) values
   ('${id(60)}','${id(1)}','${id(12)}','${id(2)}','${id(4)}','${id(3)}','${id(5)}','BRL','REAL'),
   ('${id(61)}','${id(1)}','${id(22)}','${id(2)}','${id(4)}','${id(3)}','${id(5)}','BRL','REAL');
  alter table coinops.robot_v1_live_events add unique(run_id,event_key);
  alter table coinops.robot_v1_ath_events add unique(profile_id,event_key);
  alter table coinops.robot_v1_strategy_decisions add unique(trading_engine_id,decision_id);
  insert into private.coordinator_principals(auth_uid,kind,tenant_id,shard_id,status) values
    ('${id(40)}','COORDINATOR','${id(1)}','executor-01','ACTIVE'),
    ('${id(44)}','COORDINATOR','${id(1)}','executor-02','ACTIVE'),
    ('${id(50)}','COORDINATOR','${id(30)}','executor-01','ACTIVE'),
    ('${id(54)}','EXECUTOR_FENCE','${id(1)}','executor-01','ACTIVE');
  insert into auth.sessions(id,user_id) values('${id(41)}','${id(40)}'),('${id(45)}','${id(44)}'),('${id(51)}','${id(50)}'),('${id(55)}','${id(54)}');
  insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state,generation,run_id,owner_id,expires_at,barrier_acked_at,handle_sha256)
   select r.trading_engine_id,r.tenant_id,e.executor_shard_id,'NODE_COORDINATOR','ACTIVE',1,r.id,r.lease_owner,r.lease_until,now(),
    sha256(decode(case r.id when '${id(11)}' then '${handles[12]}' when '${id(21)}' then '${handles[22]}' else '${handles[32]}' end,'hex'))
   from coinops.robot_v1_live_runs r join coinops.trading_engines e on e.id=r.trading_engine_id;
  -- A permissive historical PUBLIC policy must not defeat our restrictive one.
  create policy fixture_public_policy on coinops.robot_v1_live_slots for all to public using(true) with check(true);`);
 return db;
 }catch(error){await db.close();throw error;}
}

function claims({uid=40,session=41,tenant=1,shard='executor-01',role='coinops_coordinator_writer',extra={}}={}){
 return {iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',aud:'authenticated',sub:id(uid),session_id:id(session),
  role,exp:Math.floor(Date.now()/1000)+3600,app_metadata:{coinops_machine:{kind:role==='coinops_executor_fence'?'EXECUTOR_FENCE':'COORDINATOR',
   tenant_id:id(tenant),shard_id:shard,environment:'REAL',protocol:1}},...extra};
}
async function login(db,options={},engine=12,headersExtra={}){
 const c=claims(options),a=(await db.query('select private.coinops_coordinator_payload(a) as a from coinops.live_coordinator_authorities a where trading_engine_id=$1',[id(engine)])).rows[0]?.a;
 await db.exec('reset role');
 await db.query(`select set_config('request.jwt.claims',$1,false),set_config('request.jwt.claim.role','',false),set_config('request.headers',$2,false),set_config('request.method','POST',false)`,
  [JSON.stringify(c),JSON.stringify({'x-coinops-coordinator-authority':JSON.stringify(a),'x-coinops-coordinator-handle':handles[engine],...headersExtra})]);
 await db.exec('set role '+c.role);
 return c;
}
const val=async(db,sql,args=[])=>(await db.query(sql,args)).rows[0];

test('restricted native Auth coordinator preserves tenant/shard isolation and canonical execution',async t=>{
 const db=await setup();
 try{
  await t.test('role is NOLOGIN/NOBYPASSRLS/NOINHERIT and has no privileged membership',async()=>{
   const role=await val(db,"select rolcanlogin,rolbypassrls,rolinherit,rolsuper,rolcreaterole from pg_roles where rolname='coinops_coordinator_writer'");
   assert.ok(Object.values(role).every(x=>x===false));
   assert.equal((await val(db,"select pg_has_role('coinops_coordinator_writer','service_role','MEMBER') as allowed")).allowed,false);
   assert.equal((await val(db,"select has_column_privilege('coinops_coordinator_writer','coinops.robot_v1_live_slots','position_quantity','UPDATE') as allowed")).allowed,false);
   assert.equal((await val(db,"select has_column_privilege('coinops_coordinator_writer','coinops.robot_v1_live_runs','lease_owner','UPDATE') as allowed")).allowed,false);
  });
  await t.test('native principal reads sibling-shard exposure but no foreign tenant or legacy view',async()=>{
   await login(db);assert.equal((await val(db,'select count(*)::int as n from coinops.robot_v1_live_slots')).n,2);
   assert.deepEqual((await db.query('select lifetime_gain_count from coinops.coordinator_slot_gain_totals')).rows,[{lifetime_gain_count:2}]);
   for(const sql of ['select * from coinops.robot_v1_slot_gain_totals','select * from auth.sessions','select * from private.coordinator_principals','select * from other_product.sensitive','select other_product.public_secdef()'])await assert.rejects(db.query(sql),/permission denied/);
  });
  await t.test('fresh account probe resolves exactly its own tenant/account/shard connection and IP',async()=>{
   await db.exec('reset role');await login(db);
   const c=await db.query(`select operator_id,exchange_account_id,executor_shard_id,environment,credential_ref,status,validation_evidence
    from coinops.coordinator_account_executor_connections where operator_id=$1 and exchange_account_id=$2
      and executor_shard_id='executor-01' and environment='REAL'`,[id(3),id(5)]);
   assert.equal(c.rows.length,1);assert.equal(c.rows[0].credential_ref,'fixture-own');
   assert.deepEqual(c.rows[0].validation_evidence,{fixture:'own'});
   assert.equal((await db.query("select id,egress_ipv4,enabled from coinops.coordinator_executor_shards where id='executor-01'")).rows.length,1);
   assert.equal((await db.query("select id from coinops.coordinator_executor_shards where id='executor-02'")).rows.length,0);
   assert.equal((await db.query("select credential_ref from coinops.coordinator_account_executor_connections where executor_shard_id='executor-02'")).rows.length,0);
   assert.equal((await db.query('select credential_ref from coinops.coordinator_account_executor_connections where exchange_account_id=$1',[id(35)])).rows.length,0);
   for(const sql of ['select * from coinops.account_executor_connections','select * from coinops.executor_shards'])await assert.rejects(db.query(sql),/permission denied/);
  });
  await t.test('direct state write is fenced to one engine even with PUBLIC permissive policy',async()=>{
   await db.exec('reset role');await login(db);
   assert.equal((await db.query(`update coinops.robot_v1_live_slots set entry_state='ARMED' where id='${id(13)}' returning id`)).rows.length,1);
   assert.equal((await db.query(`update coinops.robot_v1_live_slots set entry_state='ARMED' where id='${id(23)}' returning id`)).rows.length,0);
   assert.equal((await db.query(`update coinops.robot_v1_live_slots set entry_state='ARMED' where id='${id(36)}' returning id`)).rows.length,0);
   for(const sql of [`update coinops.robot_v1_live_slots set position_quantity=999 where id='${id(13)}'`,
    `update coinops.robot_v1_live_runs set lease_owner='${id(90)}' where id='${id(11)}'`,
    `delete from coinops.robot_v1_live_orders`,`insert into coinops.robot_v1_live_runs(id) values('${id(90)}')`])await assert.rejects(db.query(sql),/permission denied/);
  });
  await t.test('immutable inserts retain idempotence and reject poisoned run/profile/owner pointers',async()=>{
   await db.exec('reset role');await login(db);
   const event=`insert into coinops.robot_v1_live_events(run_id,tenant_id,trading_engine_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,event_key,event_type)
     values($1,'${id(1)}','${id(12)}','${id(2)}','${id(4)}',$2,'${id(5)}','BRL',$3,'FIXTURE') on conflict(run_id,event_key) do nothing returning event_key`;
   assert.equal((await db.query(event,[id(11),id(3),'once'])).rows.length,1);
   assert.equal((await db.query(event,[id(11),id(3),'once'])).rows.length,0);
   await assert.rejects(db.query(event,[id(21),id(3),'bad-run']),/row-level security|SCOPE/);
   await assert.rejects(db.query(event,[id(11),id(33),'bad-owner']),/row-level security|SCOPE/);
   const ath=`insert into coinops.robot_v1_ath_events(profile_id,tenant_id,trading_engine_id,product_id,user_id,operator_id,exchange_account_id,quote_asset,event_key,environment)
    values($1,'${id(1)}','${id(12)}','${id(2)}','${id(4)}','${id(3)}','${id(5)}','BRL','ath','REAL')`;
   await db.query(ath,[id(60)]);await assert.rejects(db.query(ath,[id(61)]),/row-level security|SCOPE/);
  });
  await t.test('scope, source, handle and generation cannot be spoofed',async()=>{
   for(const mutation of [{source:'VERCEL'},{generation:2},{tenant_id:id(30)},{shard_id:'executor-02'}]){
    await db.exec('reset role');const a=(await val(db,`select private.coinops_coordinator_payload(a) as a from coinops.live_coordinator_authorities a where trading_engine_id='${id(12)}'`)).a;
    await login(db,{},12,{'x-coinops-coordinator-authority':JSON.stringify({...a,...mutation})});
    await assert.rejects(db.query(`update coinops.robot_v1_live_slots set entry_state='PLANNED' where id='${id(13)}'`),/AUTHORITY|PRINCIPAL/);
   }
   await db.exec('reset role');await login(db,{},12,{'x-coinops-coordinator-handle':'0'.repeat(64)});
   await assert.rejects(db.query(`update coinops.robot_v1_live_slots set entry_state='PLANNED' where id='${id(13)}'`),/AUTHORITY/);
  });
  await t.test('revocation, missing/foreign session, expiry and altered native metadata fail closed',async()=>{
   for(const opts of [{session:45},{session:99},{extra:{exp:1}},{extra:{role:'service_role'}},{tenant:30},{uid:99}]){
    await db.exec('reset role');await login(db,opts);
    // JWT role tampering must still run as technical role in this local verifier fixture.
    await db.exec('set role coinops_coordinator_writer');
    await assert.rejects(db.query('select id from coinops.operators'),/PRINCIPAL/);
   }
   await db.exec('reset role');await db.exec(`update private.coordinator_principals set status='DISABLED' where auth_uid='${id(40)}'`);
   await login(db);await assert.rejects(db.query('select id from coinops.operators'),/PRINCIPAL/);
   await db.exec('reset role');await db.exec(`update private.coordinator_principals set status='ACTIVE' where auth_uid='${id(40)}';delete from auth.sessions where id='${id(41)}'`);
   await login(db);await assert.rejects(db.query('select id from coinops.operators'),/PRINCIPAL/);
   await db.exec('reset role');await db.exec(`insert into auth.sessions values('${id(41)}','${id(40)}',null)`);
  });
  await t.test('typed RPC rejects foreign entities and restores legacy role on success/error',async()=>{
   await login(db);
   await assert.rejects(db.query('select coinops.prepare_robot_v1_live_order(null,null,null,null,null,null,null,null,null,null,null)'),/permission denied/);
   const result=await val(db,'select coinops.coordinator_preview_account_order_budget($1,$2,1,$3) as v',[id(3),id(5),'{}']);
   assert.equal(result.v.original_role,'coinops_coordinator_writer');assert.equal(result.v.args.p_new_orders,1);
   assert.equal((await val(db,"select current_setting('request.jwt.claim.role',true) as v")).v,'');
   await assert.rejects(db.query('select coinops.coordinator_sync_robot_v1_live_order($1,null,$2,0,0,$3,null,null,$4)',[id(24),'NEW','[]',id(70)]),/RPC_SCOPE/);
   await assert.rejects(db.query('select coinops.coordinator_prepare_robot_v1_live_order($1,$2,$3,$4,1,$5,1,null,1,$6,$7)',[id(11),id(13),'THROW','ENTRY','cid','decision',id(70)]),/FIXTURE_CANONICAL_FAILURE/);
   assert.equal((await val(db,"select current_setting('request.jwt.claim.role',true) as v")).v,'');
   assert.equal((await val(db,"select current_setting('request.jwt.claims',true)::jsonb->>'role' as v")).v,'coinops_coordinator_writer');
  });
  await t.test('read wrappers work in a true read-only GET transaction and reject wrong shard',async()=>{
   await db.exec('reset role');await login(db);await db.query("select set_config('request.method','GET',false)");await db.exec('begin read only');
   const r=await val(db,'select coinops.coordinator_read_live_ledger_snapshot_compact_v4($1,$2,$3) as v',[id(11),id(1),id(12)]);
   assert.equal(r.v.args.p_run_id,id(11));await db.exec('commit');await db.query("select set_config('request.method','POST',false)");
   await assert.rejects(db.query('select coinops.coordinator_read_executor_engine_binding($1,$2,$3,$4)',[id(1),id(3),id(5),id(22)]),/RPC_SCOPE/);
   const readiness=(await val(db,'select coinops.coordinator_partition_readiness($1,$2) as v',[id(1),'executor-01'])).v;
   assert.equal(readiness.protocol,1);assert.equal(readiness.enabled_shard,true);assert.equal(readiness.environment,'REAL');
   assert.equal(readiness.node_assigned_engine_count,1);assert.deepEqual(readiness.node_assigned_engine_ids,[id(12)]);
   assert.equal('healthy' in readiness,false);assert.equal('capacity_certified' in readiness,false);
   await assert.rejects(db.query('select coinops.coordinator_partition_readiness($1,$2)',[id(1),'executor-02']),/RPC_SCOPE/);
   await assert.rejects(db.query('select coinops.coordinator_read_live_coordinator_assignment($1)',[JSON.stringify({tenant_id:id(1),shard_id:'executor-02',trading_engine_id:id(22)})]),/RPC_SCOPE/);
  });
  await t.test('probe claims bind owner, engine and generation; sibling cannot release or post a sample',async()=>{
   await db.exec('reset role');await login(db);
   assert.equal((await val(db,'select coinops.coordinator_acquire_account_order_budget_probe($1,$2,$3) as v',[id(3),id(5),id(80)])).v,true);
   await db.exec('reset role');await login(db,{uid:44,session:45,shard:'executor-02'},22);
   await assert.rejects(db.query('select coinops.coordinator_release_account_order_budget_probe($1,$2,$3)',[id(3),id(5),id(80)]),/RPC_SCOPE/);
   await db.exec('reset role');await login(db);
   await assert.rejects(db.query("select coinops.coordinator_record_account_order_budget_sample($1,$2,$3,'executor-02',now(),0,'[]','[]','{}',null)",[id(3),id(5),id(80)]),/RPC_SCOPE/);
   assert.equal((await val(db,'select coinops.coordinator_release_account_order_budget_probe($1,$2,$3) as v',[id(3),id(5),id(80)])).v,true);
   await assert.rejects(db.query('update coinops.account_order_budget_probe_leases set expires_at=now()'),/permission denied/);
  });
  await t.test('fence, anon and authenticated roles cannot reach coordinator data or trading wrappers',async()=>{
   for(const role of ['anon','authenticated','coinops_executor_fence']){
    await db.exec('reset role');await db.exec('set role '+role);
    for(const sql of ['select * from coinops.robot_v1_live_orders','select * from coinops.coordinator_slot_gain_totals',
     `select coinops.coordinator_preview_account_order_budget('${id(3)}','${id(5)}',1,'{}')`])await assert.rejects(db.query(sql),/permission denied/);
   }
  });
  await t.test('native fence principal can observe only its own partition with current session and opaque handle',async()=>{
   await db.exec('reset role');await login(db,{uid:54,session:55,role:'coinops_executor_fence'});
   const p={environment:'REAL',trading_engine_id:id(12),executor_shard_id:'executor-01',operator_id:id(3),exchange_account_id:id(5),symbol:'SOLBRL',quote_asset:'BRL'};
   const r=await val(db,'select coinops.read_live_coordinator_authority($1,$2) as v',[JSON.stringify(p),handles[12]]);
   assert.equal(r.v.phase,'ACTIVE');
   assert.equal((await val(db,'select coinops.read_live_coordinator_authority($1,$2) as v',[JSON.stringify(p),'0'.repeat(64)])).v,null);
  });
  await t.test('a future column does not inherit a broad SELECT or UPDATE grant',async()=>{
   await db.exec('reset role');await db.exec('alter table coinops.robot_v1_live_orders add column fixture_future_private text');
   await login(db);
   await assert.rejects(db.query('select fixture_future_private from coinops.robot_v1_live_orders'),/permission denied/);
   await assert.rejects(db.query("update coinops.robot_v1_live_orders set fixture_future_private='x'"),/permission denied/);
  });
  await t.test('service-only principal control validates native Auth identity, immutable binding, audit and stale retries',async()=>{
   const meta={coinops_machine:{kind:'EXECUTOR_FENCE',tenant_id:id(1),shard_id:'executor-02',environment:'REAL',protocol:1}};
   await db.exec('reset role');
   await db.query("select set_config('request.jwt.claims',$1,false),set_config('request.jwt.claim.role','',false)",[JSON.stringify({role:'service_role'})]);
   await db.exec('set role service_role');
   const control=async(status='DISABLED',uid=90,tenant=1,shard='executor-02',kind='EXECUTOR_FENCE',request)=>{
    await db.query("select set_config('request.headers',$1,false)",[JSON.stringify(request?{'x-coinops-principal-request-id':request}:{})]);
    return (await val(db,'select coinops.control_coordinator_principal($1,$2,$3,$4,$5) as v',[id(uid),kind,id(tenant),shard,status])).v;
   };
   const editAuth=async(sql,args=[])=>{await db.exec('reset role');await db.query(sql,args);await db.exec('set role service_role');};
   const target=(await val(db,'select coinops.read_coordinator_provisioning_target($1,$2) as v',[id(1),'executor-02'])).v;
   assert.equal(target.principal_control_protocol,1);assert.equal(target.project_ref,'otdfpmsegjxpqrzisfmi');
   assert.equal(target.egress_ipv4,'192.0.2.2');
   await assert.rejects(db.query('select coinops.read_coordinator_provisioning_target($1,$2)',[id(99),'executor-02']),/TARGET_INVALID/);
   await assert.rejects(control(),/AUTH_BINDING_INVALID/);
   await editAuth(`insert into auth.users values('${id(90)}','authenticated','authenticated',$1,'{}',now(),null,null)`,[JSON.stringify(meta)]);
   await assert.rejects(control(),/AUTH_BINDING_INVALID/);
   await editAuth(`update auth.users set role='coinops_executor_fence',raw_user_meta_data='{"onplay_product":null}' where id='${id(90)}'`);
   await assert.rejects(control(),/AUTH_BINDING_INVALID/);
   await editAuth(`update auth.users set raw_user_meta_data='{}',raw_app_meta_data=$1 where id='${id(90)}'`,
    [JSON.stringify({coinops_machine:{...meta.coinops_machine,extra:'unexpected'}})]);
   await assert.rejects(control(),/AUTH_BINDING_INVALID/);
   await editAuth(`update auth.users set raw_app_meta_data=$1 where id='${id(90)}'`,[JSON.stringify(meta)]);
   await assert.rejects(control('DISABLED',90,99),/TARGET_INVALID/);
   const first=await control('DISABLED',90,1,'executor-02','EXECUTOR_FENCE',id(100));
   assert.equal(first.status,'DISABLED');assert.equal(first.changed,true);
   assert.equal((await control('DISABLED',90,1,'executor-02','EXECUTOR_FENCE',id(100))).replayed,true);
   assert.equal((await control('ACTIVE',90,1,'executor-02','EXECUTOR_FENCE',id(101))).status,'ACTIVE');
   assert.equal((await control('ACTIVE')).changed,false);
   assert.equal((await val(db,'select coinops.read_coordinator_principal($1) as v',[id(90)])).v.status,'ACTIVE');
   await assert.rejects(control('ACTIVE',90,30),/BINDING_IMMUTABLE/);
   await assert.rejects(control('ACTIVE',90,1,'executor-01'),/BINDING_IMMUTABLE/);
   await assert.rejects(control('ACTIVE',90,1,'executor-02','COORDINATOR'),/BINDING_IMMUTABLE/);
   await editAuth(`insert into auth.users values('${id(91)}','coinops_executor_fence','authenticated',$1,'{}',now(),null,null)`,[JSON.stringify(meta)]);
   await assert.rejects(control('DISABLED',91),/PARTITION_BOUND/);
   await editAuth(`delete from auth.users where id='${id(90)}'`);
   assert.equal((await control('DISABLED',90,1,'executor-02','EXECUTOR_FENCE',id(103))).status,'DISABLED');
   const stale=await control('ACTIVE',90,1,'executor-02','EXECUTOR_FENCE',id(101));
   assert.equal(stale.status,'DISABLED');assert.equal(stale.applied_status,'ACTIVE');assert.equal(stale.replayed,true);
   await assert.rejects(control('ACTIVE',90,1,'executor-02','EXECUTOR_FENCE',id(103)),/REPLAY_MISMATCH/);
   await assert.rejects(control('DISABLED',90,1,'executor-02','EXECUTOR_FENCE','not-a-uuid'),/REQUEST_INVALID/);
   await assert.rejects(db.query('select * from private.coordinator_principal_audit'),/permission denied/);
   await db.exec('reset role');
   const audit=(await db.query("select action,before_status,after_status from private.coordinator_principal_audit order by id")).rows;
   assert.deepEqual(audit,[{action:'ENROLLED',before_status:null,after_status:'DISABLED'},
    {action:'STATUS_CHANGED',before_status:'DISABLED',after_status:'ACTIVE'},
    {action:'STATUS_CHANGED',before_status:'ACTIVE',after_status:'DISABLED'}]);
   for(const role of ['anon','authenticated','coinops_coordinator_writer','coinops_executor_fence']){
    await db.exec('set role '+role);
    await assert.rejects(db.query('select coinops.read_coordinator_principal($1)',[id(90)]),/permission denied/);
    await assert.rejects(db.query('select coinops.read_coordinator_provisioning_target($1,$2)',[id(1),'executor-02']),/permission denied/);
    await assert.rejects(db.query("select coinops.control_coordinator_principal($1,'EXECUTOR_FENCE',$2,'executor-02','ACTIVE')",[id(90),id(1)]),/permission denied/);
    await db.exec('reset role');
   }
  });
 }finally{await db.close();}
});
