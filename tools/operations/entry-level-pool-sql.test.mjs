import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {before,beforeEach,after,test} from 'node:test';
import assert from 'node:assert/strict';
const require=createRequire(process.env.COINOPS_SQL_FIXTURE_PACKAGE ?? new URL('../testing/account-pause-sql/package.json',import.meta.url));
const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const q=s=>"'"+String(s).replaceAll("'","''")+"'";
const j=x=>q(JSON.stringify(x))+'::jsonb';
const query=async sql=>(await db.query(sql)).rows;
const hash='a'.repeat(64),lease=id(9);
before(async()=>{
 await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
 create schema auth;create schema coinops;
 create function auth.jwt() returns jsonb language sql as $$select jsonb_build_object('role',current_setting('request.jwt.claim.role',true))$$;
 create table coinops.operators(id uuid,product_id uuid,tenant_id uuid,user_id uuid,status text,kill_switch boolean);
 create table coinops.exchange_accounts(id uuid,operator_id uuid,status text,kill_switch boolean);
 create table coinops.executor_shards(id text,enabled boolean);
 create table coinops.trading_engines(id uuid,operator_id uuid,exchange_account_id uuid,environment text,status text,
  symbol text,slot_count integer,executor_shard_id text,kill_switch boolean,strategy_config_pending boolean);
 create table coinops.robot_v1_live_runs(id uuid,product_id uuid,tenant_id uuid,user_id uuid,operator_id uuid,exchange_account_id uuid,
  trading_engine_id uuid,symbol text,asset text,quote_asset text,slot_count integer,status text,lease_owner uuid,lease_until timestamptz,last_error text,config_snapshot jsonb,
  entry_regime text default 'NORMAL',config_version integer default 3);
 create table coinops.robot_v1_live_preparations(trading_engine_id uuid,slot_count integer,live_enabled boolean,kill_switch boolean,monthly_target integer default 7);
 create table coinops.robot_v1_live_alerts(trading_engine_id uuid,severity text,resolved_at timestamptz);
 create table coinops.robot_v1_live_slots(id uuid primary key,run_id uuid,product_id uuid,tenant_id uuid,user_id uuid,operator_id uuid,
  exchange_account_id uuid,trading_engine_id uuid,slot_number integer,entry_state text,operation_sequence integer,target_buy_price numeric,
  entry_reference_price numeric,position_quantity numeric,operational_rank integer,missed_at timestamptz,entry_origin text);
 create table coinops.robot_v1_live_slot_accounts(trading_engine_id uuid,slot_number integer,gain_count integer,balance_brl numeric);
 create table coinops.robot_v1_slot_gain_totals(trading_engine_id uuid,slot_number integer,environment text,asset text,product_id uuid,
  tenant_id uuid,user_id uuid,operator_id uuid,exchange_account_id uuid,period_key text,lifetime_gain_count integer,monthly_gain_count integer);
 create table coinops.robot_v1_live_orders(run_id uuid,slot_id uuid,operation_sequence integer,status text,executed_quantity numeric,cumulative_quote numeric,trades_reconciled boolean);
 create table coinops.robot_v1_live_events(id uuid default gen_random_uuid(),run_id uuid,product_id uuid,tenant_id uuid,user_id uuid,operator_id uuid,exchange_account_id uuid,
  trading_engine_id uuid,quote_asset text,event_key text,event_type text,slot_number integer,details jsonb,observed_at timestamptz default now(),unique(run_id,event_key));
 grant usage on schema coinops,auth to service_role;
 grant select on all tables in schema coinops to service_role;
 grant update on coinops.robot_v1_live_runs,coinops.robot_v1_live_slots,
  coinops.trading_engines,coinops.robot_v1_live_preparations to service_role;
 grant insert on coinops.robot_v1_live_events to service_role;
 insert into coinops.operators values('${id(1)}','${id(2)}','${id(3)}','${id(4)}','ACTIVE',false);
 insert into coinops.exchange_accounts values('${id(5)}','${id(1)}','ACTIVE',false);
 insert into coinops.executor_shards values('executor-01',true),('executor-02',true);
 insert into coinops.trading_engines values('${id(6)}','${id(1)}','${id(5)}','REAL','ACTIVE','BTCBRL',25,'executor-01',false,false);
 insert into coinops.robot_v1_live_runs values('${id(7)}','${id(2)}','${id(3)}','${id(4)}','${id(1)}','${id(5)}','${id(6)}',
  'BTCBRL','BTC','BRL',25,'ACTIVE','${lease}',now()+interval '1 hour',null,'{}','NORMAL',3);
 insert into coinops.robot_v1_live_preparations values('${id(6)}',25,true,false,7);
 insert into coinops.robot_v1_live_slots select ('00000000-0000-4000-8000-'||lpad((100+n)::text,12,'0'))::uuid,
  '${id(7)}','${id(2)}','${id(3)}','${id(4)}','${id(1)}','${id(5)}','${id(6)}',n,'PLANNED',3,1000-n,1000-n,0,n,null,'GRID' from generate_series(1,25) n;
 insert into coinops.robot_v1_live_slot_accounts select '${id(6)}',n,0,22 from generate_series(1,25) n;
 set request.jwt.claim.role='service_role';`);
 await db.exec(readFileSync(new URL('../../supabase/migrations/20261026144000_fix_monthly_priority_event_schema.sql',import.meta.url),'utf8'));
 await db.exec(`alter table coinops.robot_v1_live_slots add column last_credited_sell_client_order_id text,
  add column last_take_profit_price numeric default 1049,add column position_committed_quote numeric default 0;
 alter table coinops.robot_v1_live_slot_accounts add column operator_id uuid default '${id(1)}',
  add column exchange_account_id uuid default '${id(5)}';
 alter table coinops.robot_v1_live_orders add column client_order_id text,add column side text,add column purpose text,
  add column slot_number integer,add column product_id uuid,add column tenant_id uuid,add column user_id uuid,
  add column operator_id uuid,add column exchange_account_id uuid,add column trading_engine_id uuid;`);
 const goalMigration=readFileSync(new URL('../../supabase/migrations/20261103110000_cumulative_slot_goals.sql',import.meta.url),'utf8');
 await db.exec(goalMigration.split('-- GOAL_CORE_END')[0]+'commit;');
 await db.exec(readFileSync(new URL('../../supabase/migrations/20261224115654_uncommitted_entry_level_pool.sql',import.meta.url),'utf8'));
});
after(async()=>{await db.close()});
const run=id(7),engine=id(6),held=id(101),waiting=id(102),pool='UNCOMMITTED_LEVEL_POOL_V1';
const period=async()=>(await query("select to_char(now() at time zone 'America/Campo_Grande','YYYY-MM') as p"))[0].p;
let target;
beforeEach(async()=>{
 const p=await period();
 // Reset only this in-memory database; no env, remote connection or production credentials are used.
 await db.exec(`delete from coinops.robot_v1_live_orders;delete from coinops.robot_v1_live_events;
 delete from coinops.robot_v1_slot_gain_totals;delete from coinops.robot_v1_live_alerts;
 delete from coinops.robot_v1_live_slots where slot_number>25;
 delete from coinops.robot_v1_live_slot_accounts where slot_number>25;
 update coinops.trading_engines set slot_count=25,status='ACTIVE',strategy_config_pending=false;
 update coinops.robot_v1_live_runs set slot_count=25,config_snapshot='{}',lease_owner='${lease}',lease_until=now()+interval '1 hour',last_error=null;
 update coinops.robot_v1_live_preparations set slot_count=25;
 update coinops.robot_v1_live_slots set entry_state='PLANNED',position_quantity=0,operation_sequence=3,
  target_buy_price=1000-slot_number,entry_reference_price=1000-slot_number,entry_origin='GRID',
  operational_rank=slot_number,missed_at=null,last_credited_sell_client_order_id=null,
  trading_engine_id='${engine}',tenant_id='${id(3)}';
 update coinops.robot_v1_live_slot_accounts set gain_count=0,balance_brl=22;
 set request.jwt.claim.role='service_role';`);
 if (!(await query('select slot_goal_policy from coinops.robot_v1_live_preparations'))[0].slot_goal_policy) {
  const policy={policy:'CUMULATIVE_LIFETIME_V1',anchor_at:p+'-01T12:00:00Z',
   schedule:[{effective_period:p,monthly_target:7,source:'RECONCILED_FIRST_BUY_BASELINE'}]};
  await db.exec('update coinops.robot_v1_live_preparations set slot_goal_policy='+j(policy));
 }
 target=Number((await query('select coinops.cumulative_slot_goal_target(slot_goal_policy,now()) as n from coinops.robot_v1_live_preparations'))[0].n);
 await db.exec(`update coinops.robot_v1_live_slots set entry_state='CLOSED',operational_rank=null,
  entry_origin='REENTRY',last_credited_sell_client_order_id='credited-sell' where id='${held}';
 update coinops.robot_v1_live_slot_accounts set gain_count=${target} where slot_number=1;
 insert into coinops.robot_v1_slot_gain_totals values('${engine}',1,'REAL','BTC','${id(2)}','${id(3)}','${id(4)}',
  '${id(1)}','${id(5)}','${p}',${target},${target});
 insert into coinops.robot_v1_live_orders(run_id,slot_id,operation_sequence,status,executed_quantity,cumulative_quote,
  trades_reconciled,client_order_id,side,purpose,slot_number,product_id,tenant_id,user_id,operator_id,exchange_account_id,trading_engine_id)
 values('${run}','${held}',3,'FILLED',1,999,true,'credited-buy','BUY','ENTRY',1,'${id(2)}','${id(3)}',
  '${id(4)}','${id(1)}','${id(5)}','${engine}'),
 ('${run}','${held}',3,'FILLED',1,1049,true,'credited-sell','SELL','TP',1,'${id(2)}','${id(3)}',
  '${id(4)}','${id(1)}','${id(5)}','${engine}');`);
 const sources={[held]:{run_id:run,engine_id:engine,slot_id:held,price:999,source_origin:'GRID',plan_id:'f'.repeat(64)}};
 await db.exec('update coinops.robot_v1_live_runs set config_snapshot='+j({entry_price_sources:sources}));
});
const expected=async()=>(await query(`select jsonb_agg(jsonb_build_object('id',s.id,'n',s.slot_number,'state',s.entry_state,
 'sequence',s.operation_sequence,'price',s.target_buy_price,'reference',s.entry_reference_price,'position',s.position_quantity,
 'monthly',coalesce(g.monthly_gain_count,0),'lifetime',coalesce(g.lifetime_gain_count,0)) order by s.slot_number) as value
 from coinops.robot_v1_live_slots s left join coinops.robot_v1_slot_gain_totals g
 on g.trading_engine_id=s.trading_engine_id and g.slot_number=s.slot_number and g.environment='REAL' where s.run_id='${run}'`))[0].value;
const assignments=()=>[{id:held,slotNumber:1,previousPrice:999,price:998,sourceId:waiting,sourceOrigin:'GRID',rank:null,goalHeld:true},
 {id:waiting,slotNumber:2,previousPrice:998,price:999,sourceId:held,sourceOrigin:'GRID',rank:1}];
const context=(mode=pool)=>({regime:'NORMAL',config_version:3,monthly_target:7,shard:'executor-01',
 goal_policy:'CUMULATIVE_LIFETIME_V1',goal_target:target,...(mode?{level_pool_policy:mode}:{})});
const call=async({ex,as=assignments(),owner=lease,plan=hash,ctx=context()}={})=>`select coinops.allocate_live_monthly_entry_levels(
 '${run}','${owner}','${plan}',${q(await period())},${j(ex??await expected())},${j(as)},${j(ctx)}) as proof`;
const facts=async()=>({
 slots:await query("select to_jsonb(s)-'target_buy_price'-'entry_reference_price'-'operational_rank' as fact from coinops.robot_v1_live_slots s order by slot_number"),
 accounts:await query('select * from coinops.robot_v1_live_slot_accounts order by slot_number'),
 orders:await query('select * from coinops.robot_v1_live_orders order by client_order_id'),
 gains:await query('select * from coinops.robot_v1_slot_gain_totals'),
 policy:await query('select monthly_target,slot_goal_policy from coinops.robot_v1_live_preparations')});
const rejected=async(params,pattern)=>{
 const before=await facts(),ex=await expected();
 await assert.rejects(query(await call(params)),pattern);
 assert.deepEqual(await expected(),ex);assert.deepEqual(await facts(),before);
 assert.equal((await query('select count(*)::int as n from coinops.robot_v1_live_events'))[0].n,0);
};

test('opt-in reuses held future level, preserves CLOSED/rank/sequence/capital/history and immutable replay',async()=>{
 await db.exec(`update coinops.robot_v1_live_slots set entry_state='OPEN',position_quantity=1 where id='${id(103)}';
 insert into coinops.robot_v1_live_orders(run_id,slot_id,operation_sequence,status,executed_quantity,cumulative_quote,
  trades_reconciled,client_order_id,side,purpose,slot_number,product_id,tenant_id,user_id,operator_id,exchange_account_id,trading_engine_id)
 values('${run}','${id(103)}',3,'NEW',0,0,false,'sibling-active-tp','SELL','TP',3,'${id(2)}','${id(3)}',
  '${id(4)}','${id(1)}','${id(5)}','${engine}')`);
 const before=await facts(),ex=await expected(),sql=await call({ex});
 await db.exec('set role service_role');let proof;
 try{proof=(await query(sql))[0].proof;}finally{await db.exec('reset role');}
 assert.equal(proof.level_pool_policy,pool);assert.equal(proof.price_sources[waiting].source_origin,'GRID');
 assert.equal(proof.price_sources[waiting].source_slot_id,held);assert.equal(proof.price_sources[held].goal_held_level,true);
 assert.equal((await query(`select target_buy_price from coinops.robot_v1_live_slots where id='${waiting}'`))[0].target_buy_price,'999');
 const heldRow=(await query(`select * from coinops.robot_v1_live_slots where id='${held}'`))[0];
 assert.equal(heldRow.entry_state,'CLOSED');assert.equal(heldRow.operation_sequence,3);assert.equal(heldRow.operational_rank,null);
 assert.equal(heldRow.entry_origin,'REENTRY');assert.deepEqual(await facts(),before);
 assert.equal((await query(`select coinops.cumulative_slot_entry_eligible('${run}',1,now()) as eligible`))[0].eligible,false);
 assert.deepEqual((await query(sql))[0].proof,proof);
 assert.equal((await query('select count(*)::int as n from coinops.robot_v1_live_events'))[0].n,1);
 assert.equal((await query('select config_snapshot from coinops.robot_v1_live_runs'))[0].config_snapshot.entry_level_pool_policy,pool);
});

test('legacy context keeps rejecting CLOSED donors and accepts its original ordinary PLANNED permutation',async()=>{
 await rejected({ctx:context(null)},/COMMITTED_SLOT/);
 const as=[{id:id(103),slotNumber:3,previousPrice:997,price:996,sourceId:id(104),sourceOrigin:'GRID',rank:3},
  {id:id(104),slotNumber:4,previousPrice:996,price:997,sourceId:id(103),sourceOrigin:'GRID',rank:4}];
 const result=(await query(await call({as,ctx:context(null)})))[0].proof;
 assert.equal(result.level_pool_policy,undefined);assert.equal(result.price_sources[id(103)].source_slot_id,undefined);
});

test('closed holder cannot impersonate an ordinary candidate, gain a rank or lose the goal guard',async()=>{
 const as=assignments();delete as[0].goalHeld;await rejected({as},/COMMITTED_SLOT/);
 as[0].goalHeld=true;as[0].rank=1;await rejected({as},/COMMITTED_SLOT/);
 await db.exec('update coinops.robot_v1_slot_gain_totals set lifetime_gain_count=0;update coinops.robot_v1_live_slot_accounts set gain_count=0');
 await rejected({},/COMMITTED_SLOT/);
});

test('all-at-goal release cannot be falsely classified as held',async()=>{
 await db.exec(`insert into coinops.robot_v1_slot_gain_totals
 select '${engine}',n,'REAL','BTC','${id(2)}','${id(3)}','${id(4)}','${id(1)}','${id(5)}',${q(await period())},${target},${target}
 from generate_series(2,25)n;update coinops.robot_v1_live_slot_accounts set gain_count=${target}`);
 await rejected({},/COMMITTED_SLOT/);
});

test('exact credited TP must exist, match own operation and be a reconciled FILLED SELL with actual execution',async()=>{
 for(const mutation of [
  "client_order_id='foreign-sell'","side='BUY'","purpose='ENTRY'","operation_sequence=2",
  "status='CANCELED'","executed_quantity=0","cumulative_quote=0","trades_reconciled=false",
  `tenant_id='${id(88)}'`,`trading_engine_id='${id(88)}'`]){
  await db.exec('begin');await db.exec("update coinops.robot_v1_live_orders set "+mutation+" where client_order_id='credited-sell'");
  await assert.rejects(query(await call()),/COMMITTED_SLOT/);await db.exec('rollback');
 }
});

test('every order of held operation must be known terminal, reconciled and exactly scoped',async()=>{
 for(const status of ['PREPARED','NEW','PARTIALLY_FILLED','FAILED','UNKNOWN',null]){
  await db.exec('begin');await db.exec('update coinops.robot_v1_live_orders set status='+(status?q(status):'null')+" where client_order_id='credited-buy'");
  await assert.rejects(query(await call()),/COMMITTED_SLOT/);await db.exec('rollback');
 }
 for(const status of ['CANCELED','EXPIRED','EXPIRED_IN_MATCH','REJECTED']){
  await db.exec('begin');await db.exec("update coinops.robot_v1_live_orders set status="+q(status)+",executed_quantity=0,cumulative_quote=0 where client_order_id='credited-buy'");
  assert.equal((await query(await call()))[0].proof.level_pool_policy,pool);await db.exec('rollback');
 }
 await db.exec('begin');
 await db.exec(`insert into coinops.robot_v1_live_orders(run_id,slot_id,operation_sequence,status,executed_quantity,cumulative_quote,trades_reconciled)
  values('${run}','${held}',2,'NEW',0,0,true)`);
 await assert.rejects(query(await call()),/COMMITTED_SLOT/);await db.exec('rollback');
 await db.exec("update coinops.robot_v1_live_orders set trades_reconciled=false where client_order_id='credited-buy'");
 await rejected({},/COMMITTED_SLOT/);
});

test('OPEN, partial position, MISSED and goal-marked PLANNED cannot donate',async()=>{
 for(const mutation of ["entry_state='OPEN'","position_quantity=.001","missed_at=now()","entry_state='MISSED'","entry_state='PLANNED'"]){
  await db.exec('begin');await db.exec('update coinops.robot_v1_live_slots set '+mutation+` where id='${held}'`);
  await assert.rejects(query(await call()),/COMMITTED_SLOT/);await db.exec('rollback');
 }
 await db.exec(`insert into coinops.robot_v1_live_orders(run_id,slot_id,operation_sequence,status,executed_quantity,cumulative_quote,trades_reconciled)
  values('${run}','${waiting}',3,'PARTIALLY_FILLED',.01,1,false)`);
 await rejected({},/COMMITTED_SLOT/);
});

test('full permutation and scoped BEFORE provenance reject forged, foreign or minted sources',async()=>{
 for(const mutate of [a=>a[1].price=1001,a=>a[1].sourceId=id(188),a=>a[1].sourceOrigin='REENTRY',
  a=>a[1].sourceId=waiting,a=>a[0].slotNumber=25]){
  const as=assignments();mutate(as);await rejected({as},/NOT_A_PERMUTATION|LEVEL_SOURCE_INVALID|COMMITTED_SLOT/);
 }
 await db.exec(`update coinops.robot_v1_live_runs set config_snapshot=jsonb_set(config_snapshot,'{entry_price_sources,${held},engine_id}',${j(id(188))})`);
 await rejected({},/LEVEL_SOURCE_INVALID/);
});

test('lease, caller, exact context, complete tenant snapshot and gain evidence remain fail closed',async()=>{
 await rejected({owner:id(88)},/LEASE_DENIED/);
 await rejected({ctx:context('UNKNOWN_POOL')},/SNAPSHOT_CHANGED/);
 const ex=await expected();ex[0].sequence++;await rejected({ex},/SNAPSHOT_CHANGED/);
 await rejected({ex:ex.slice(1)},/INPUT_INVALID/);
 await db.exec("set request.jwt.claim.role='authenticated'");await rejected({},/SCOPE_DENIED/);
 await db.exec("set request.jwt.claim.role='service_role'");
 await db.exec(`update coinops.robot_v1_live_slots set tenant_id='${id(188)}' where slot_number=25`);
 await rejected({},/INCOMPLETE/);
});

test('transaction interruption rolls back levels/event/checkpoint and function privileges remain restricted',async()=>{
 const ex=await expected(),before=await facts(),snapshot=(await query('select config_snapshot from coinops.robot_v1_live_runs'))[0];
 await db.exec('begin');await query(await call());await db.exec('rollback');
 assert.deepEqual(await expected(),ex);assert.deepEqual(await facts(),before);
 assert.deepEqual((await query('select config_snapshot from coinops.robot_v1_live_runs'))[0],snapshot);
 const signature='coinops.allocate_live_monthly_entry_levels(uuid,uuid,text,text,jsonb,jsonb,jsonb)';
 assert.deepEqual((await query(`select has_function_privilege('authenticated','${signature}','execute') as auth,
 has_function_privilege('anon','${signature}','execute') as anon,has_function_privilege('service_role','${signature}','execute') as service`))[0],
 {auth:false,anon:false,service:true});
});
