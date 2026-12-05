-- Public catalog-only trigger definitions captured READ ONLY from CoinOps on 2026-12-05.
-- Synthetic rows only; never bootstrap a remote database with this fixture.
create table coinops.robot_v1_live_preparation_events (
 "id" uuid default gen_random_uuid() not null,
 "product_id" uuid not null,
 "tenant_id" uuid not null,
 "user_id" uuid not null,
 "asset" text,
 "config_version" integer not null,
 "event_type" text not null,
 "snapshot" jsonb not null,
 "observed_at" timestamp with time zone default now() not null,
 "operator_id" uuid not null,
 "exchange_account_id" uuid not null,
 "trading_engine_id" uuid,
 "quote_asset" text, primary key(id));
alter table coinops.robot_v1_live_preparation_events enable row level security;
alter table coinops.robot_v1_live_preparation_events force row level security;
create table coinops.automation_refresh_signals (trading_engine_id uuid primary key,operator_id uuid,exchange_account_id uuid,environment text,symbol text,last_txid bigint,revision bigint not null default 1,changed_at timestamptz default now());

CREATE OR REPLACE FUNCTION private.coinops_resolve_engine(p_product uuid, p_tenant uuid, p_user uuid, p_environment text, p_asset text, p_engine uuid DEFAULT NULL::uuid, p_account uuid DEFAULT NULL::uuid)
 RETURNS coinops.trading_engines
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare e coinops.trading_engines%rowtype; begin
 select x.* into strict e from coinops.trading_engines x
 join coinops.operators o on o.id=x.operator_id
 join coinops.exchange_accounts a on a.id=x.exchange_account_id and a.operator_id=o.id
 where o.product_id=p_product and o.tenant_id=p_tenant and o.user_id=p_user
  and x.environment=p_environment and x.base_asset=p_asset
  and (p_account is null or x.exchange_account_id=p_account)
  and ((p_engine is not null and x.id=p_engine)
    or (p_engine is null and p_account is null and a.is_legacy_default and x.legacy_compatible));
 return e;
exception when no_data_found or too_many_rows then raise exception 'COINOPS_ENGINE_SCOPE_DENIED';
end $function$
;
revoke all on function private.coinops_resolve_engine(uuid,uuid,uuid,text,text,uuid,uuid) from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_coordinator_bulk_queue_call()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select coalesce(pg_catalog.current_setting('role',true)='service_role'
    and pg_catalog.current_setting('request.method',true)='POST'
    and pg_catalog.current_setting('request.path',true) in
      ('/rpc/admit_strategy_bulk_next','/rest/v1/rpc/admit_strategy_bulk_next'),false);
$function$
;
revoke all on function private.coinops_coordinator_bulk_queue_call() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_parent_engine(p_table text, p_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare result uuid;
begin
  if p_table not in ('robot_v1_configs','robot_v1_cycles','robot_v1_slots','robot_v1_slot_operations',
    'robot_v1_testnet_runs','robot_v1_testnet_slots','robot_v1_testnet_orders','robot_v1_testnet_events',
    'robot_v1_live_runs','robot_v1_live_slots','robot_v1_live_orders','robot_v1_live_events',
    'robot_v1_ath_profiles','robot_v1_manual_adjustments') then
    raise exception 'COINOPS_ENGINE_PARENT_INVALID';
  end if;
  if p_table='robot_v1_manual_adjustments' then
    select trading_engine_id into result from coinops.robot_v1_manual_adjustments where id=p_id;
    if result is null then
      select trading_engine_id into result from coinops.robot_v1_live_adjustment_items
        where id=p_id and gain_units<>0;
    end if;
    if result is null then raise exception 'COINOPS_ENGINE_PARENT_MISSING'; end if;
  else
    execute format('select trading_engine_id from coinops.%I where id=$1',p_table)
      into strict result using p_id;
  end if;
  if result is null then raise exception 'COINOPS_ENGINE_PARENT_UNBOUND'; end if;
  return result;
exception when no_data_found then raise exception 'COINOPS_ENGINE_PARENT_MISSING';
end $function$
;
revoke all on function private.coinops_parent_engine(text,uuid) from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_row_engine_context(j jsonb, p_table text, p_environment text, p_parent text, p_parent_column text, p_account_only boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare e coinops.trading_engines%rowtype; parent_id uuid; wanted uuid;
 env text:=coalesce(j->>'environment',p_environment); asset text:=j->>'asset';
 o coinops.operators%rowtype; a coinops.exchange_accounts%rowtype; parent_table text; begin
 wanted:=nullif(j->>'trading_engine_id','')::uuid;
 if wanted is null and (p_table='robot_v1_real_prepared_slot_accounts'
  or (p_table='robot_v1_manual_adjustments' and env='REAL')) then
  select x.id into strict wanted from coinops.trading_engines x join coinops.operators op on op.id=x.operator_id
   join coinops.exchange_accounts ac on ac.id=x.exchange_account_id
   where op.product_id=(j->>'product_id')::uuid and op.tenant_id=(j->>'tenant_id')::uuid
    and op.user_id=(j->>'user_id')::uuid and x.environment='REAL' and x.symbol=asset||'USDC'
    and ac.is_legacy_default and x.config->>'historical_preparation_only'='true';
 end if;
 if p_parent is not null and j->>p_parent_column is not null then
  parent_id:=private.coinops_parent_engine(p_parent,(j->>p_parent_column)::uuid);
 elsif p_table='robot_v1_strategy_decisions' and j->>'cycle_id' is not null then
  parent_id:=private.coinops_parent_engine(case env when 'REAL' then 'robot_v1_live_runs' when 'TESTNET' then 'robot_v1_testnet_runs' else 'robot_v1_cycles' end,(j->>'cycle_id')::uuid);
 elsif p_table='robot_v1_monthly_slot_gains' then
  parent_table:=case when j->>'evidence_basis' in ('MANUAL_TARGET_GAIN','MANUAL_GAIN_REVERSAL') then 'robot_v1_manual_adjustments'
   when env='REAL' then 'robot_v1_live_orders' when env='TESTNET' then 'robot_v1_testnet_events' else 'robot_v1_slot_operations' end;
  parent_id:=private.coinops_parent_engine(parent_table,(j->>'source_id')::uuid);
 elsif p_table='robot_v1_manual_adjustments' and j->>'reversal_of' is not null then
  parent_id:=private.coinops_parent_engine('robot_v1_manual_adjustments',(j->>'reversal_of')::uuid);
 end if;
 if parent_id is not null then
  if wanted is not null and wanted<>parent_id then raise exception 'COINOPS_ENGINE_PARENT_MISMATCH'; end if;
  wanted:=parent_id;
 end if;
 if wanted is not null then
  select * into strict e from coinops.trading_engines where id=wanted;
  asset:=coalesce(asset,e.base_asset); env:=coalesce(env,e.environment);
 elsif asset is null and j->>'symbol' is not null then
  select x.* into strict e from coinops.trading_engines x join coinops.operators op on op.id=x.operator_id
   join coinops.exchange_accounts ac on ac.id=x.exchange_account_id
   where op.product_id=(j->>'product_id')::uuid and op.tenant_id=(j->>'tenant_id')::uuid
    and op.user_id=(j->>'user_id')::uuid and x.symbol=j->>'symbol' and x.environment=env
    and ac.is_legacy_default and x.legacy_compatible;
  wanted:=e.id; asset:=e.base_asset;
 end if;
 if wanted is null and asset is null and p_account_only then
  select * into strict o from coinops.operators where product_id=(j->>'product_id')::uuid
   and tenant_id=(j->>'tenant_id')::uuid and user_id=(j->>'user_id')::uuid;
  select * into strict a from coinops.exchange_accounts where operator_id=o.id
   and ((j->>'exchange_account_id' is not null and id=(j->>'exchange_account_id')::uuid)
    or (j->>'exchange_account_id' is null and is_legacy_default));
  if j->>'operator_id' is not null and (j->>'operator_id')::uuid<>o.id then raise exception 'COINOPS_OPERATOR_SCOPE_DENIED'; end if;
  return jsonb_build_object('operator_id',o.id,'exchange_account_id',a.id,'trading_engine_id',null,'quote_asset',coalesce(j->>'quote_asset',case when env='REAL' then 'BRL' end));
 end if;
 e:=private.coinops_resolve_engine((j->>'product_id')::uuid,(j->>'tenant_id')::uuid,(j->>'user_id')::uuid,
  env,asset,wanted,nullif(j->>'exchange_account_id','')::uuid);
 if (j->>'operator_id' is not null and (j->>'operator_id')::uuid<>e.operator_id)
  or (j->>'symbol' is not null and j->>'symbol'<>e.symbol)
  or (j->>'quote_asset' is not null and j->>'quote_asset'<>e.quote_asset
    and p_table<>'robot_v1_real_prepared_slot_accounts') then raise exception 'COINOPS_ENGINE_IDENTITY_MISMATCH'; end if;
 return jsonb_build_object('operator_id',e.operator_id,'exchange_account_id',e.exchange_account_id,
   'trading_engine_id',e.id,'quote_asset',e.quote_asset);
exception when no_data_found or too_many_rows then raise exception 'COINOPS_ENGINE_SCOPE_DENIED'; end $function$
;
revoke all on function private.coinops_row_engine_context(jsonb,text,text,text,text,boolean) from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_bind_engine_context()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare j jsonb:=to_jsonb(new); c jsonb; parent uuid; e coinops.trading_engines%rowtype; begin
 c:=private.coinops_row_engine_context(j,tg_table_name,nullif(tg_argv[0],''),nullif(tg_argv[1],''),nullif(tg_argv[2],''),tg_argv[3]::boolean);
 if tg_op='UPDATE' and (old.operator_id,old.exchange_account_id,old.trading_engine_id,old.quote_asset)
  is distinct from ((c->>'operator_id')::uuid,(c->>'exchange_account_id')::uuid,(c->>'trading_engine_id')::uuid,c->>'quote_asset') then
  raise exception 'COINOPS_ENGINE_IDENTITY_IMMUTABLE';
 end if;
 -- A slot/run pair must agree even when old schemas only constrain its user.
 if j->>'slot_id' is not null and tg_table_name in ('robot_v1_testnet_orders','robot_v1_live_orders','robot_v1_slot_operations','robot_v1_audit_events') then
  parent:=private.coinops_parent_engine(case when tg_table_name='robot_v1_live_orders' then 'robot_v1_live_slots'
    when tg_table_name='robot_v1_testnet_orders' then 'robot_v1_testnet_slots' else 'robot_v1_slots' end,(j->>'slot_id')::uuid);
  if parent<>(c->>'trading_engine_id')::uuid then raise exception 'COINOPS_ENGINE_SLOT_MISMATCH'; end if;
 end if;
 if tg_op='INSERT' and j ? 'physical_slot_id' and c->>'trading_engine_id' is not null then
  select * into strict e from coinops.trading_engines where id=(c->>'trading_engine_id')::uuid;
  if not e.legacy_compatible then c:=c||jsonb_build_object('physical_slot_id',e.environment||':'||e.id||':'||(j->>'slot_number')); end if;
 end if;
 if j->>'previous_run_id' is not null and tg_table_name in ('robot_v1_testnet_runs','robot_v1_live_runs') then
  parent:=private.coinops_parent_engine(tg_table_name,(j->>'previous_run_id')::uuid);
  if parent<>(c->>'trading_engine_id')::uuid then raise exception 'COINOPS_ENGINE_PREVIOUS_RUN_MISMATCH'; end if;
 end if;
 new:=jsonb_populate_record(new,c); return new;
end $function$
;
revoke all on function private.coinops_bind_engine_context() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_coordinator_guard_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_row record;
  v_mode text := tg_argv[0];
  v_engine uuid;
  v_old_engine uuid;
  v_target_run uuid;
  v_target_tenant uuid;
  v_authority coinops.live_coordinator_authorities%rowtype;
  v_run coinops.robot_v1_live_runs%rowtype;
  v_headers jsonb;
  v_scope jsonb;
  v_before jsonb;
  v_after jsonb;
  v_successor boolean:=false;
begin
  if tg_op='DELETE' then v_row:=old; else v_row:=new; end if;
  if v_mode='ENGINE_SELF' then v_engine:=v_row.id; else v_engine:=v_row.trading_engine_id; end if;
  if tg_op='UPDATE' then
    if v_mode='ENGINE_SELF' then v_old_engine:=old.id; else v_old_engine:=old.trading_engine_id; end if;
    if v_old_engine is distinct from v_engine then
      perform pg_catalog.pg_advisory_xact_lock_shared(
        pg_catalog.hashtextextended('coinops-live-coordinator:'||x.engine::text,0))
        from (select distinct e.engine from (values (v_old_engine),(v_engine)) e(engine)
          where e.engine is not null order by e.engine) x;
      if exists(select 1 from coinops.live_coordinator_authorities a where a.trading_engine_id in (v_old_engine,v_engine))
        then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    end if;
  end if;
  if v_mode in ('DECISION','ENV_TENANT') then
    if v_row.environment<>'REAL' then
      if tg_op<>'UPDATE' then
        if tg_op='DELETE' then return old; else return new; end if;
      elsif old.environment<>'REAL' then return new;
      end if;
    end if;
  end if;
  if v_mode='RUN' then
    v_target_run:=v_row.id;
    v_target_tenant:=v_row.tenant_id;
    if tg_op='UPDATE' and pg_catalog.current_setting('coinops.coordinator_lease_write',true)=v_target_run::text
      then return new; end if;
  elsif v_mode='RUN_CHILD' then
    v_target_run:=v_row.run_id;
    v_target_tenant:=v_row.tenant_id;
  elsif v_mode='DECISION' then
    v_target_run:=v_row.cycle_id;
    v_target_tenant:=v_row.tenant_id;
  elsif v_mode in ('ENGINE_TENANT','ENV_TENANT','FILL') then
    v_target_tenant:=v_row.tenant_id;
  end if;

  if v_engine is null then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  perform pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('coinops-live-coordinator:'||v_engine::text,0));
  select * into v_authority from coinops.live_coordinator_authorities a
    where a.trading_engine_id=v_engine for share;
  if not found then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  if tg_op='UPDATE' then
    if v_mode='ENGINE_SELF' then
      if old.id is distinct from new.id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif old.trading_engine_id is distinct from new.trading_engine_id then
      raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID';
    end if;
    if v_mode in ('RUN','RUN_CHILD','DECISION','ENGINE_TENANT','ENV_TENANT','FILL') then
      if old.tenant_id is distinct from new.tenant_id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    end if;
    if v_mode='RUN' then
      if (old.id,old.lease_owner,old.lease_until) is distinct from (new.id,new.lease_owner,new.lease_until)
        then raise exception 'COINOPS_COORDINATOR_LEASE_WRITE_DENIED' using errcode='42501'; end if;
    elsif v_mode='RUN_CHILD' then
      if old.run_id is distinct from new.run_id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif v_mode='DECISION' then
      if old.cycle_id is distinct from new.cycle_id or old.environment is distinct from new.environment
        then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif v_mode='ENV_TENANT' then
      if old.environment is distinct from new.environment then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif v_mode='FILL' then
      if old.order_id is distinct from new.order_id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    end if;
  end if;

  -- The authenticated operator must still be able to close an engine's BUY
  -- gates before waiting on the current owner or an unavailable executor.
  -- The only bypass is monotone; reopening still requires ACTIVE authority.
  if pg_catalog.current_setting('role',true)='service_role' and tg_op='UPDATE'
    and tg_table_name in ('trading_engines','robot_v1_live_preparations') then
    v_before := pg_catalog.to_jsonb(old);
    v_after := pg_catalog.to_jsonb(new);
    if v_after->'kill_switch'='true'::jsonb and v_before->'kill_switch' in ('true'::jsonb,'false'::jsonb)
      and v_before-array['kill_switch','updated_at']=v_after-array['kill_switch','updated_at'] then
      if v_before->'kill_switch'='true'::jsonb then return old; end if;
      return new;
    end if;
    if tg_table_name='trading_engines' and private.coinops_coordinator_bulk_queue_call()
      and v_before->'strategy_config_pending'='false'::jsonb and v_after->'strategy_config_pending'='true'::jsonb
      and v_before-array['strategy_config_pending','updated_at']=v_after-array['strategy_config_pending','updated_at']
      and exists(select 1 from coinops.strategy_bulk_engine_updates u
        join coinops.strategy_bulk_batches b on b.id=u.batch_id
        where u.trading_engine_id=v_engine and u.tenant_id=v_authority.tenant_id and u.status='PENDING'
          and b.status in ('PENDING','APPLYING')) then
      return new;
    end if;
  end if;

  -- The canonical multi-engine admission RPC only queues an exact PENDING
  -- proposal; it cannot apply one. Each engine's lease still guards application.
  if tg_op='INSERT' and tg_table_name='strategy_bulk_engine_updates'
    and private.coinops_coordinator_bulk_queue_call() then
    if v_row.status='PENDING' and v_row.error_code is null and v_row.applied_at is null
      and exists(
        select 1 from coinops.strategy_bulk_batches b
        join coinops.robot_v1_live_runs r on r.id=v_target_run and r.trading_engine_id=v_engine and r.status='ACTIVE'
        cross join lateral pg_catalog.jsonb_array_elements(b.request_payload->'engines') with ordinality q(item,ordinal)
        where b.id=v_row.batch_id and b.status in ('PENDING','APPLYING')
          and (b.product_id,b.tenant_id,b.user_id,b.operator_id,b.created_by) is not distinct from
            (r.product_id,r.tenant_id,r.user_id,r.operator_id,r.user_id)
          and (v_row.product_id,v_row.tenant_id,v_row.user_id,v_row.operator_id,v_row.exchange_account_id,
            v_row.symbol,v_row.quote_asset) is not distinct from
            (r.product_id,r.tenant_id,r.user_id,r.operator_id,r.exchange_account_id,r.symbol,r.quote_asset)
          and v_target_tenant=v_authority.tenant_id
          and q.ordinal>b.admission_cursor and q.ordinal<=b.admission_cursor+25
          and q.item->>'engine_id'=v_engine::text and q.item->>'expected_run_id'=v_target_run::text
          and q.item->>'expected_profile_id'=v_row.profile_id::text
          and (q.item->>'expected_version')::integer=v_row.strategy_version_before
          and v_row.strategy_version_after=v_row.strategy_version_before+1
          and v_row.parameter_key=coalesce(b.request_payload#>>'{scope,parameterKey}',b.request_payload#>>'{scope,parameter}')
          and coalesce(b.request_payload#>>'{scope,applyPolicy}',v_row.apply_policy)=v_row.apply_policy
          and v_row.old_values=pg_catalog.jsonb_build_object(v_row.parameter_key,
            coalesce(q.item->>'expected_value',q.item->>'expected_post_ath_spacing_rate')::numeric)
          and v_row.new_values=pg_catalog.jsonb_build_object(v_row.parameter_key,
            coalesce(q.item->>'new_value',q.item->>'new_post_ath_spacing_rate')::numeric)
      ) then return new; end if;
    raise exception 'COINOPS_COORDINATOR_BULK_QUEUE_SCOPE_DENIED' using errcode='42501';
  end if;

  if v_mode='FILL' then
    select o.run_id into v_target_run from coinops.robot_v1_live_orders o
      where o.id=v_row.order_id and o.tenant_id=v_target_tenant and o.trading_engine_id=v_engine;
    if not found then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
  end if;
  select * into v_run from coinops.robot_v1_live_runs r where r.id=v_authority.run_id;
  v_headers := coalesce(nullif(pg_catalog.current_setting('request.headers',true),''),'{}')::jsonb;
  v_scope := (v_headers->>'x-coinops-coordinator-authority')::jsonb;
  if not found or v_authority.state not in ('ACTIVE','DRAINING') or v_authority.barrier_acked_at is null
    or not private.coinops_coordinator_matches(v_authority,v_run,v_scope,v_headers->>'x-coinops-coordinator-handle',
      pg_catalog.clock_timestamp())
    or (v_mode in ('RUN','RUN_CHILD','DECISION','ENGINE_TENANT','ENV_TENANT','FILL') and v_target_tenant is distinct from v_authority.tenant_id)
    then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501'; end if;
  perform private.coinops_coordinator_assert_principal(
    case when v_authority.control or v_authority.assigned_source='VERCEL' then 'service_role'
      else 'coinops_coordinator_writer' end,
    v_authority.tenant_id,v_authority.shard_id);
  if v_mode='BUDGET' then
    if v_row.executor_shard_id is distinct from v_authority.shard_id
      then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
  elsif v_target_run is not null and v_target_run is distinct from v_authority.run_id then
    -- The canonical cycle rollover may seed a successor within the same
    -- transaction. It is not authority to write orders on the successor.
    if tg_op='INSERT' and v_mode='RUN' then
      v_successor := v_run.status='COMPLETED' and v_row.previous_run_id=v_run.id
        and (v_row.product_id,v_row.operator_id,v_row.exchange_account_id,v_row.symbol,v_row.quote_asset)
          is not distinct from (v_run.product_id,v_run.operator_id,v_run.exchange_account_id,v_run.symbol,v_run.quote_asset)
        and v_row.status='ACTIVE' and v_row.lease_owner is null and v_row.lease_until is null
        and not exists(select 1 from coinops.robot_v1_live_runs r
          where r.previous_run_id=v_run.id);
    elsif tg_op='INSERT' and tg_table_name in ('robot_v1_live_slots','robot_v1_live_events') then
      v_successor := v_run.status='COMPLETED' and exists(select 1 from coinops.robot_v1_live_runs r
        where r.id=v_target_run and r.previous_run_id=v_run.id and r.tenant_id=v_authority.tenant_id
          and r.trading_engine_id=v_engine and r.xmin=pg_catalog.pg_current_xact_id()::xid);
    end if;
    if v_successor is not true then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
  end if;
  if tg_op='DELETE' then return old; else return new; end if;
end;
$function$
;
revoke all on function private.coinops_coordinator_guard_write() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_emit_automation_refresh()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  row_data jsonb;
  account_id uuid;
  engine_id uuid;
  owner_id uuid;
  engine coinops.trading_engines%rowtype;
  current_tx bigint := txid_current();
begin
  if tg_op='UPDATE' and new is not distinct from old then return new; end if;
  row_data := to_jsonb(case when tg_op='DELETE' then old else new end);
  account_id := nullif(row_data->>'exchange_account_id','')::uuid;
  if tg_table_name='operators' then
    owner_id := (row_data->>'id')::uuid;
  elsif tg_table_name='exchange_accounts' then
    account_id := (row_data->>'id')::uuid;
  elsif tg_table_name='trading_engines' then
    engine_id := (row_data->>'id')::uuid;
  else
    engine_id := nullif(row_data->>'trading_engine_id','')::uuid;
  end if;
  for engine in select e.* from coinops.trading_engines e
    where (engine_id is not null and e.id=engine_id)
       or (owner_id is not null and e.operator_id=owner_id)
       or (engine_id is null and account_id is not null and e.exchange_account_id=account_id)
  loop
    insert into coinops.automation_refresh_signals
      (trading_engine_id,operator_id,exchange_account_id,environment,symbol,last_txid)
    values (engine.id,engine.operator_id,engine.exchange_account_id,engine.environment,engine.symbol,current_tx)
    on conflict (trading_engine_id) do update
      set revision=coinops.automation_refresh_signals.revision+1,
          last_txid=excluded.last_txid,changed_at=now()
      where coinops.automation_refresh_signals.last_txid is distinct from excluded.last_txid;
  end loop;
  if tg_op='DELETE' then return old; end if;
  return new;
end $function$
;
revoke all on function private.coinops_emit_automation_refresh() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION coinops.audit_robot_v1_ath_config_save()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if new.next_config_version is null or
     (new.next_config_version is not distinct from old.next_config_version and
      new.next_gain_rate is not distinct from old.next_gain_rate and
      new.next_normal_spacing_rate is not distinct from old.next_normal_spacing_rate and
      new.next_post_ath_spacing_rate is not distinct from old.next_post_ath_spacing_rate and
      new.ath_floor_reference is not distinct from old.ath_floor_reference) then
    return new;
  end if;
  if new.next_config_version <= coalesce(old.next_config_version, old.config_version)
     or new.product_id is distinct from old.product_id or new.tenant_id is distinct from old.tenant_id
     or new.user_id is distinct from old.user_id or new.environment is distinct from old.environment
     or new.asset is distinct from old.asset then
    raise exception 'COINOPS_ATH_CONFIG_VERSION_OR_SCOPE_INVALID';
  end if;
  insert into coinops.robot_v1_ath_events
    (profile_id,product_id,tenant_id,user_id,environment,asset,event_key,event_type,details,observed_at)
  values (new.id,new.product_id,new.tenant_id,new.user_id,new.environment,new.asset,
    'STRATEGY_CONFIG_SAVED:' || new.next_config_version,'STRATEGY_CONFIG_SAVED',
    jsonb_build_object('next_config_version',new.next_config_version,'gain_rate',new.next_gain_rate,
      'normal_spacing_rate',new.next_normal_spacing_rate,'post_ath_spacing_rate',new.next_post_ath_spacing_rate,
      'floor_reference',new.ath_floor_reference,'evidence_basis','ATOMIC_PROFILE_UPDATE'),clock_timestamp());
  return new;
end;
$function$
;
revoke all on function coinops.audit_robot_v1_ath_config_save() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_physical_slot_bound_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare n integer; row_data jsonb:=to_jsonb(new); value integer;
begin
  if tg_table_name='robot_v1_monthly_slot_gains' and row_data->>'environment'<>'REAL' then return new; end if;
  select e.slot_count into n from coinops.trading_engines e
    where e.id=new.trading_engine_id and e.operator_id=new.operator_id and e.environment='REAL'
      and (not(row_data ? 'exchange_account_id') or e.exchange_account_id=(row_data->>'exchange_account_id')::uuid);
  if n is null then raise exception 'COINOPS_ENGINE_SLOT_SCOPE_DENIED'; end if;
  if row_data ? 'run_id' and not exists(select 1 from coinops.robot_v1_live_runs r
    where r.id=(row_data->>'run_id')::uuid and r.trading_engine_id=new.trading_engine_id
      and r.slot_count=n) then raise exception 'COINOPS_ENGINE_SLOT_SCOPE_DENIED'; end if;
  foreach value in array array[(row_data->>'slot_number')::integer,(row_data->>'operational_rank')::integer,
    (row_data->>'post_ath_group_rank')::integer,(row_data->>'anchor_slot_number')::integer] loop
    if value is not null and (value<1 or value>n) then raise exception 'COINOPS_PHYSICAL_SLOT_OUT_OF_RANGE'; end if;
  end loop;
  if row_data ? 'resolved_slot_numbers' and exists(select 1 from jsonb_array_elements_text(row_data->'resolved_slot_numbers') v
    where v::integer not between 1 and n) then raise exception 'COINOPS_PHYSICAL_SLOT_OUT_OF_RANGE'; end if;
  return new;
end $function$
;
revoke all on function private.coinops_physical_slot_bound_guard() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_strategy_buy_gate()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_pending boolean;
  v_check boolean := false;
begin
  if new.side = 'BUY' then
    if tg_op = 'INSERT' then
      v_check := true;
    else
      v_check := old.submission_guarded_at is null and new.submission_guarded_at is not null;
    end if;
  end if;
  if v_check then
    -- The order identifies its engine through the immutable run. Locking the
    -- engine serializes this check with bulk admission's FOR UPDATE gate.
    select e.strategy_config_pending into v_pending
      from coinops.robot_v1_live_runs r
      join coinops.trading_engines e on e.id = r.trading_engine_id
      where r.id = new.run_id for share of e;
    if v_pending is null then
      raise exception 'COINOPS_STRATEGY_ENGINE_SCOPE_MISSING';
    elsif v_pending then
      raise exception 'COINOPS_STRATEGY_CONFIG_UPDATE_PENDING';
    end if;
  end if;
  return new;
end $function$
;
revoke all on function private.coinops_strategy_buy_gate() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_touch_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if current_setting('app.coinops_import', true) = 'on' then
    return new;
  end if;

  new.updated_at = pg_catalog.timezone('utc', pg_catalog.now());
  return new;
end;
$function$
;
revoke all on function private.coinops_touch_updated_at() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION coinops.preserve_live_submission_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if old.submission_guarded_at is not null
    and new.submission_guarded_at is distinct from old.submission_guarded_at then
    raise exception 'COINOPS_LIVE_SUBMISSION_GUARD_IMMUTABLE';
  end if;
  return new;
end $function$
;
revoke all on function coinops.preserve_live_submission_guard() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_live_slot_topology_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare engine_count integer; preparation_count integer;
begin
  select e.slot_count into engine_count from coinops.trading_engines e
    where e.id=new.trading_engine_id and e.operator_id=new.operator_id
      and e.exchange_account_id=new.exchange_account_id and e.environment='REAL';
  if engine_count is null then raise exception 'COINOPS_ENGINE_SLOT_SCOPE_DENIED'; end if;
  if tg_table_name='robot_v1_live_runs' then
    if tg_op='INSERT' and new.slot_count is null then new.slot_count:=engine_count; end if;
    select p.slot_count into preparation_count from coinops.robot_v1_live_preparations p
      where p.trading_engine_id=new.trading_engine_id and p.operator_id=new.operator_id
        and p.exchange_account_id=new.exchange_account_id;
    if preparation_count is distinct from engine_count then raise exception 'COINOPS_ENGINE_SLOT_TOPOLOGY_INVALID'; end if;
    if tg_op='UPDATE' and new.slot_count is distinct from old.slot_count then
      raise exception 'COINOPS_ENGINE_SLOT_COUNT_IMMUTABLE';
    end if;
    if new.config_snapshot ? 'slot_count' and
      (jsonb_typeof(new.config_snapshot->'slot_count') is distinct from 'number'
        or new.config_snapshot->>'slot_count' !~ '^[1-9][0-9]*$'
        or (new.config_snapshot->>'slot_count')::numeric<>engine_count) then
      raise exception 'COINOPS_ENGINE_SLOT_TOPOLOGY_INVALID';
    end if;
  elsif tg_op='UPDATE' and new.slot_count is distinct from old.slot_count then
    raise exception 'COINOPS_ENGINE_SLOT_COUNT_IMMUTABLE';
  end if;
  if new.slot_count is distinct from engine_count then raise exception 'COINOPS_ENGINE_SLOT_TOPOLOGY_INVALID'; end if;
  return new;
end $function$
;
revoke all on function private.coinops_live_slot_topology_guard() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION coinops.preserve_cumulative_slot_goal_history()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare v_period text;v_schedule jsonb;
begin
 if old.slot_goal_policy is not null then
  if new.slot_goal_policy is distinct from old.slot_goal_policy then
   if coalesce(nullif(current_setting('request.jwt.claim.role',true),''),auth.jwt()->>'role','')='service_role'
    and (to_jsonb(new)-array['slot_goal_policy','updated_at']-
      array(select a.attname::text from pg_catalog.pg_attribute a where a.attrelid=tg_relid and a.attgenerated<>''))=
     (to_jsonb(old)-array['slot_goal_policy','updated_at']-
      array(select a.attname::text from pg_catalog.pg_attribute a where a.attrelid=tg_relid and a.attgenerated<>''))
    and new.slot_goal_policy=(case when new.trading_engine_id='fa551904-15da-4e17-8259-b0a76e206fac'::uuid
    and new.exchange_account_id='5580c011-6ff1-44bd-b568-85932b424ceb'::uuid
    and new.slot_goal_policy->'anchor_correction'->>'policy'='THYELY_NOVEMBER_START_V1'
   then coinops.november_thyely_slot_goal_policy(old.slot_goal_policy)
   else coinops.october_slot_goal_policy(old.slot_goal_policy)end)
    and exists(select 1 from coinops.robot_v1_live_events ev
     join coinops.robot_v1_live_runs r on r.id=ev.run_id
     where ev.trading_engine_id=new.trading_engine_id and ev.operator_id=new.operator_id
      and ev.exchange_account_id=new.exchange_account_id and ev.product_id=new.product_id
      and ev.tenant_id=new.tenant_id and ev.user_id=new.user_id
      and ev.event_key=new.slot_goal_policy->'anchor_correction'->>'event_key'
      and ev.event_type='SLOT_GOAL_START_CORRECTED'
      and ev.details->'before'=old.slot_goal_policy and ev.details->'after'=new.slot_goal_policy
      and ev.details->>'authorization'=(case when new.slot_goal_policy->'anchor_correction'->>'policy'='THYELY_NOVEMBER_START_V1'
   then 'OWNER_20261103_THYELY_NOVEMBER_START' else 'OWNER_20261103_EXCLUDE_SEPTEMBER_TEST'end)
      and r.trading_engine_id=ev.trading_engine_id and r.operator_id=ev.operator_id
      and r.exchange_account_id=ev.exchange_account_id and r.product_id=ev.product_id
      and r.tenant_id=ev.tenant_id and r.user_id=ev.user_id
      and r.status='ACTIVE' and r.last_error is null and r.lease_owner is not null
      and r.lease_until>clock_timestamp() and ev.details->>'lease_owner'=r.lease_owner::text)
   then return new;end if;
   raise exception 'COINOPS_SLOT_GOAL_HISTORY_IMMUTABLE';
  end if;
  if new.monthly_target is distinct from old.monthly_target then
   v_period:=to_char((date_trunc('month',clock_timestamp() at time zone 'America/Campo_Grande')+interval '1 month'),'YYYY-MM');
   select coalesce(jsonb_agg(value order by value->>'effective_period'),'[]') into v_schedule
    from jsonb_array_elements(old.slot_goal_policy->'schedule') where value->>'effective_period'<>v_period;
   new.slot_goal_policy:=jsonb_set(old.slot_goal_policy,'{schedule}',v_schedule||jsonb_build_array(jsonb_build_object(
    'effective_period',v_period,'monthly_target',new.monthly_target,'source','CONFIG_VERSION:'||new.config_version::text)));
  end if;
 elsif new.slot_goal_policy is not null then
  perform coinops.cumulative_slot_goal_target(new.slot_goal_policy,clock_timestamp());
 end if;
 return new;
end $function$
;
revoke all on function coinops.preserve_cumulative_slot_goal_history() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION coinops.audit_robot_v1_live_preparation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  insert into coinops.robot_v1_live_preparation_events
    (operator_id,exchange_account_id,trading_engine_id,quote_asset,product_id,tenant_id,user_id,asset,config_version,event_type,snapshot)
  values (new.operator_id,new.exchange_account_id,new.trading_engine_id,new.quote_asset,new.product_id,new.tenant_id,new.user_id,
    case when tg_table_name = 'robot_v1_live_preparations' then new.asset else null end,
    new.config_version,case when tg_op = 'INSERT' then 'SEEDED' else 'UPDATED' end,
    to_jsonb(new) - 'created_at' - 'updated_at');
  return new;
end $function$
;
revoke all on function coinops.audit_robot_v1_live_preparation() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

CREATE OR REPLACE FUNCTION private.coinops_guard_strategy_decision()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if tg_op = 'UPDATE' then
    if (new.product_id,new.tenant_id,new.user_id,new.environment,new.asset,new.decision_id,new.strategy_version,new.cycle_id,new.slot_id,new.operation_id,new.operation_sequence,new.action_type,new.target_price,new.target_notional,new.priority,new.reason,new.expected_next_state,new.created_at)
       is distinct from
       (old.product_id,old.tenant_id,old.user_id,old.environment,old.asset,old.decision_id,old.strategy_version,old.cycle_id,old.slot_id,old.operation_id,old.operation_sequence,old.action_type,old.target_price,old.target_notional,old.priority,old.reason,old.expected_next_state,old.created_at) then
      raise exception 'COINOPS_STRATEGY_DECISION_IMMUTABLE';
    end if;
    return new;
  end if;
  if new.environment = 'TESTNET' then
    if not exists (select 1 from coinops.robot_v1_testnet_runs r where r.id=new.cycle_id and r.product_id=new.product_id and r.tenant_id=new.tenant_id and r.user_id=new.user_id and r.asset=new.asset)
      or (new.slot_id is not null and not exists (select 1 from coinops.robot_v1_testnet_slots s where s.id=new.slot_id and s.run_id=new.cycle_id)) then
      raise exception 'COINOPS_STRATEGY_DECISION_SCOPE_INVALID';
    end if;
  elsif new.environment = 'REAL' then
    if not exists (select 1 from coinops.robot_v1_live_runs r where r.id=new.cycle_id and r.product_id=new.product_id and r.tenant_id=new.tenant_id and r.user_id=new.user_id and r.asset=new.asset)
      or (new.slot_id is not null and not exists (select 1 from coinops.robot_v1_live_slots s where s.id=new.slot_id and s.run_id=new.cycle_id)) then
      raise exception 'COINOPS_STRATEGY_DECISION_SCOPE_INVALID';
    end if;
  else
    if not exists (select 1 from coinops.robot_v1_cycles c where c.id=new.cycle_id and c.product_id=new.product_id and c.tenant_id=new.tenant_id and c.user_id=new.user_id and c.asset=new.asset and c.execution_mode='SHADOW')
      or (new.slot_id is not null and not exists (select 1 from coinops.robot_v1_slots s where s.id=new.slot_id and s.cycle_id=new.cycle_id)) then
      raise exception 'COINOPS_STRATEGY_DECISION_SCOPE_INVALID';
    end if;
  end if;
  return new;
end $function$
;
revoke all on function private.coinops_guard_strategy_decision() from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_ath_events";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_ath_events FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('', 'robot_v1_ath_profiles', 'profile_id', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_ath_events";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_ath_events FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('DECISION');

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_ath_events";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_ath_events FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_ath_profiles";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_ath_profiles FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('', '', '', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_ath_profiles";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_ath_profiles FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('ENV_TENANT');

drop trigger if exists "robot_v1_ath_config_atomic_audit" on coinops."robot_v1_ath_profiles";
CREATE TRIGGER robot_v1_ath_config_atomic_audit AFTER UPDATE ON coinops.robot_v1_ath_profiles FOR EACH ROW EXECUTE FUNCTION coinops.audit_robot_v1_ath_config_save();

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_ath_profiles";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_ath_profiles FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_live_events";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_live_events FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('REAL', 'robot_v1_live_runs', 'run_id', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_live_events";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_events FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('RUN_CHILD');

drop trigger if exists "ab_coinops_physical_slot_bound" on coinops."robot_v1_live_events";
CREATE TRIGGER ab_coinops_physical_slot_bound BEFORE INSERT OR UPDATE OF slot_number, trading_engine_id ON coinops.robot_v1_live_events FOR EACH ROW EXECUTE FUNCTION private.coinops_physical_slot_bound_guard();

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_live_events";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_events FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_live_orders";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('REAL', 'robot_v1_live_runs', 'run_id', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_live_orders";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('RUN_CHILD');

drop trigger if exists "ab_coinops_physical_slot_bound" on coinops."robot_v1_live_orders";
CREATE TRIGGER ab_coinops_physical_slot_bound BEFORE INSERT OR UPDATE OF slot_number, trading_engine_id ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION private.coinops_physical_slot_bound_guard();

drop trigger if exists "coinops_strategy_buy_gate" on coinops."robot_v1_live_orders";
CREATE TRIGGER coinops_strategy_buy_gate BEFORE INSERT OR UPDATE OF submission_guarded_at ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION private.coinops_strategy_buy_gate();

drop trigger if exists "robot_v1_live_orders_touch" on coinops."robot_v1_live_orders";
CREATE TRIGGER robot_v1_live_orders_touch BEFORE UPDATE ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION private.coinops_touch_updated_at();

drop trigger if exists "robot_v1_live_submission_guard_immutable" on coinops."robot_v1_live_orders";
CREATE TRIGGER robot_v1_live_submission_guard_immutable BEFORE UPDATE OF submission_guarded_at ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION coinops.preserve_live_submission_guard();

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_live_orders";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_orders FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_live_preparations";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_live_preparations FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('REAL', '', '', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_live_preparations";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_preparations FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('ENGINE_TENANT');

drop trigger if exists "ab_coinops_live_slot_topology" on coinops."robot_v1_live_preparations";
CREATE TRIGGER ab_coinops_live_slot_topology BEFORE INSERT OR UPDATE OF trading_engine_id, operator_id, exchange_account_id, slot_count ON coinops.robot_v1_live_preparations FOR EACH ROW EXECUTE FUNCTION private.coinops_live_slot_topology_guard();

drop trigger if exists "preserve_cumulative_slot_goal_history" on coinops."robot_v1_live_preparations";
CREATE TRIGGER preserve_cumulative_slot_goal_history BEFORE UPDATE ON coinops.robot_v1_live_preparations FOR EACH ROW EXECUTE FUNCTION coinops.preserve_cumulative_slot_goal_history();

drop trigger if exists "robot_v1_live_preparations_audit" on coinops."robot_v1_live_preparations";
CREATE TRIGGER robot_v1_live_preparations_audit AFTER INSERT OR UPDATE ON coinops.robot_v1_live_preparations FOR EACH ROW EXECUTE FUNCTION coinops.audit_robot_v1_live_preparation();

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_live_preparations";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_preparations FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_live_runs";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_live_runs FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('REAL', '', '', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_live_runs";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_runs FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('RUN');

drop trigger if exists "ab_coinops_live_slot_topology" on coinops."robot_v1_live_runs";
CREATE TRIGGER ab_coinops_live_slot_topology BEFORE INSERT OR UPDATE OF trading_engine_id, operator_id, exchange_account_id, slot_count, config_snapshot ON coinops.robot_v1_live_runs FOR EACH ROW EXECUTE FUNCTION private.coinops_live_slot_topology_guard();

drop trigger if exists "robot_v1_live_runs_touch" on coinops."robot_v1_live_runs";
CREATE TRIGGER robot_v1_live_runs_touch BEFORE UPDATE ON coinops.robot_v1_live_runs FOR EACH ROW EXECUTE FUNCTION private.coinops_touch_updated_at();

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_live_runs";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_runs FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_live_slots";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_live_slots FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('REAL', 'robot_v1_live_runs', 'run_id', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_live_slots";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_slots FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('RUN_CHILD');

drop trigger if exists "ab_coinops_physical_slot_bound" on coinops."robot_v1_live_slots";
CREATE TRIGGER ab_coinops_physical_slot_bound BEFORE INSERT OR UPDATE OF slot_number, operational_rank, post_ath_group_rank, trading_engine_id ON coinops.robot_v1_live_slots FOR EACH ROW EXECUTE FUNCTION private.coinops_physical_slot_bound_guard();

drop trigger if exists "robot_v1_live_slots_touch" on coinops."robot_v1_live_slots";
CREATE TRIGGER robot_v1_live_slots_touch BEFORE UPDATE ON coinops.robot_v1_live_slots FOR EACH ROW EXECUTE FUNCTION private.coinops_touch_updated_at();

drop trigger if exists "zz_automation_refresh" on coinops."robot_v1_live_slots";
CREATE TRIGGER zz_automation_refresh AFTER INSERT OR DELETE OR UPDATE ON coinops.robot_v1_live_slots FOR EACH ROW EXECUTE FUNCTION private.coinops_emit_automation_refresh();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_strategy_decisions";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_strategy_decisions FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('', '', '', 'false');

drop trigger if exists "ab_coinops_coordinator_write" on coinops."robot_v1_strategy_decisions";
CREATE TRIGGER ab_coinops_coordinator_write BEFORE INSERT OR DELETE OR UPDATE ON coinops.robot_v1_strategy_decisions FOR EACH ROW EXECUTE FUNCTION private.coinops_coordinator_guard_write('DECISION');

drop trigger if exists "robot_v1_strategy_decision_guard" on coinops."robot_v1_strategy_decisions";
CREATE TRIGGER robot_v1_strategy_decision_guard BEFORE INSERT OR UPDATE ON coinops.robot_v1_strategy_decisions FOR EACH ROW EXECUTE FUNCTION private.coinops_guard_strategy_decision();

drop trigger if exists "aa_coinops_engine_context" on coinops."robot_v1_live_preparation_events";
CREATE TRIGGER aa_coinops_engine_context BEFORE INSERT OR UPDATE ON coinops.robot_v1_live_preparation_events FOR EACH ROW EXECUTE FUNCTION private.coinops_bind_engine_context('REAL', '', '', 'true');
