begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

-- Native Supabase Auth users have a dedicated NOLOGIN role. No service key,
-- signing key, authenticator membership, direct SQL login or operator session
-- is delegated to a coordinator. Provisioning is a separate reviewed step.
create table private.coordinator_principals (
  auth_uid uuid primary key,
  kind text not null check(kind in ('COORDINATOR','EXECUTOR_FENCE')),
  tenant_id uuid not null,
  shard_id text not null references coinops.executor_shards(id) on delete restrict,
  environment text not null default 'REAL' check(environment='REAL'),
  status text not null default 'DISABLED' check(status in ('ACTIVE','DISABLED')),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  unique(kind,tenant_id,shard_id,environment)
);
alter table private.coordinator_principals enable row level security;
alter table private.coordinator_principals force row level security;
revoke all on private.coordinator_principals from public,anon,authenticated,
  service_role,coinops_coordinator_writer,coinops_executor_fence;

create function private.assert_live_coordinator_auth_principal(
  p_expected_role text,p_tenant uuid,p_shard text
) returns void language plpgsql stable security definer set search_path='' as $$
declare
  c jsonb:=coalesce(nullif(pg_catalog.current_setting('request.jwt.claims',true),''),'{}')::jsonb;
  m jsonb;
  v_uid uuid;
  v_session uuid;
  v_kind text;
begin
  if p_expected_role is null or p_expected_role not in ('coinops_coordinator_writer','coinops_executor_fence')
    or pg_catalog.current_setting('role',true) is distinct from p_expected_role
    or c->>'role' is distinct from p_expected_role
    or c->>'iss' is distinct from 'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1'
    or c->>'aud' is distinct from 'authenticated'
    or not coalesce((c->>'exp') ~ '^[0-9]{1,15}$',false)
    or coalesce((c->>'exp')::numeric,0)<=extract(epoch from pg_catalog.clock_timestamp())
    or p_tenant is null or p_shard is null then
    raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';
  end if;
  begin v_uid:=(c->>'sub')::uuid;v_session:=(c->>'session_id')::uuid;
  exception when invalid_text_representation then
    raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';
  end;
  v_kind:=case p_expected_role when 'coinops_coordinator_writer' then 'COORDINATOR' else 'EXECUTOR_FENCE' end;
  m:=c->'app_metadata'->'coinops_machine';
  if v_uid is null or v_session is null or auth.uid() is distinct from v_uid
    or m->>'kind' is distinct from v_kind or m->>'tenant_id' is distinct from p_tenant::text
    or m->>'shard_id' is distinct from p_shard or m->>'environment' is distinct from 'REAL'
    or m->'protocol' is distinct from '1'::jsonb
    or not exists(select 1 from private.coordinator_principals p
      join coinops.executor_shards s on s.id=p.shard_id and s.enabled
      where p.auth_uid=v_uid and p.kind=v_kind and p.tenant_id=p_tenant and p.shard_id=p_shard
        and p.environment='REAL' and p.status='ACTIVE')
    or not exists(select 1 from auth.sessions s where s.id=v_session and s.user_id=v_uid
      and (s.not_after is null or s.not_after>pg_catalog.clock_timestamp())) then
    raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';
  end if;
end;
$$;

create function private.coordinator_request_principal()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare p private.coordinator_principals%rowtype;c jsonb;
begin
  c:=coalesce(nullif(pg_catalog.current_setting('request.jwt.claims',true),''),'{}')::jsonb;
  begin select * into p from private.coordinator_principals where auth_uid=(c->>'sub')::uuid;
  exception when invalid_text_representation then raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';end;
  if not found or p.kind<>'COORDINATOR' then raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';end if;
  perform private.assert_live_coordinator_auth_principal('coinops_coordinator_writer',p.tenant_id,p.shard_id);
  return pg_catalog.jsonb_build_object('auth_uid',p.auth_uid,'tenant_id',p.tenant_id,'shard_id',p.shard_id);
end;
$$;

-- Stable read visibility deliberately includes this tenant's sibling shards:
-- capital/exposure/order budgets are account-global. No writes follow from it.
create function private.coordinator_operator_visible(p_operator uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from coinops.operators o where o.id=p_operator
   and o.tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid);
$$;
create function private.coordinator_engine_visible(p_engine uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from coinops.trading_engines e join coinops.operators o on o.id=e.operator_id
   where e.id=p_engine and e.environment='REAL'
   and o.tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid);
$$;

create function private.coordinator_write_context()
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare p jsonb:=private.coordinator_request_principal();h jsonb;headers jsonb;
  a coinops.live_coordinator_authorities%rowtype;r coinops.robot_v1_live_runs%rowtype;
begin
  headers:=coalesce(nullif(pg_catalog.current_setting('request.headers',true),''),'{}')::jsonb;
  h:=(headers->>'x-coinops-coordinator-authority')::jsonb;
  if h is null or h->>'tenant_id' is distinct from p->>'tenant_id'
    or h->>'shard_id' is distinct from p->>'shard_id' or h->>'source' is distinct from 'NODE_COORDINATOR' then
    raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';
  end if;
  -- Canonical lock order is run -> authority. Take UPDATE immediately rather
  -- than SHARE-then-upgrade: concurrent acknowledged SELL SQL transactions
  -- must serialize here instead of deadlocking while upgrading two run locks.
  select * into r from coinops.robot_v1_live_runs where id=(h->>'run_id')::uuid for update;
  if not found then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';end if;
  -- No external I/O or lease extension occurs while these SQL locks are held.
  select * into a from coinops.live_coordinator_authorities
    where trading_engine_id=(h->>'trading_engine_id')::uuid for share;
  if not found or a.assigned_source<>'NODE_COORDINATOR' or a.control or a.state not in ('ACTIVE','DRAINING')
    or a.barrier_acked_at is null then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';end if;
  if not private.coinops_coordinator_matches(a,r,h,headers->>'x-coinops-coordinator-handle',pg_catalog.clock_timestamp())
    then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';end if;
  return private.coinops_coordinator_payload(a)||pg_catalog.jsonb_build_object(
    'product_id',r.product_id,'operator_id',r.operator_id,'exchange_account_id',r.exchange_account_id,
    'symbol',r.symbol,'quote_asset',r.quote_asset,'environment','REAL');
end;
$$;

-- Read-only twin for GET RPCs. No row lock or heartbeat update is legal in a
-- PostgREST GET transaction; writes still use the locked proof above.
create function private.coordinator_read_context()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare p jsonb:=private.coordinator_request_principal();h jsonb;headers jsonb;
 a coinops.live_coordinator_authorities%rowtype;r coinops.robot_v1_live_runs%rowtype;
begin
 headers:=coalesce(nullif(pg_catalog.current_setting('request.headers',true),''),'{}')::jsonb;
 h:=(headers->>'x-coinops-coordinator-authority')::jsonb;
 if h is null or h->>'tenant_id' is distinct from p->>'tenant_id' or h->>'shard_id' is distinct from p->>'shard_id'
   or h->>'source' is distinct from 'NODE_COORDINATOR' then
   raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';end if;
 select * into a from coinops.live_coordinator_authorities where trading_engine_id=(h->>'trading_engine_id')::uuid;
 if not found or a.assigned_source<>'NODE_COORDINATOR' or a.control or a.state not in ('ACTIVE','DRAINING')
   or a.barrier_acked_at is null then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';end if;
 select * into r from coinops.robot_v1_live_runs where id=a.run_id;
 if not found or not private.coinops_coordinator_matches(a,r,h,headers->>'x-coinops-coordinator-handle',pg_catalog.clock_timestamp())
   then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';end if;
 return private.coinops_coordinator_payload(a)||pg_catalog.jsonb_build_object('operator_id',r.operator_id,
   'exchange_account_id',r.exchange_account_id,'product_id',r.product_id,'quote_asset',r.quote_asset);
end;
$$;

create function private.coordinator_batch_status_allowed(p_batch uuid,p_status text)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare a jsonb:=private.coordinator_write_context();
begin
 if not exists(select 1 from coinops.strategy_bulk_engine_updates i where i.batch_id=p_batch
   and i.trading_engine_id=(a->>'trading_engine_id')::uuid and i.run_id=(a->>'run_id')::uuid) then return false;end if;
 if p_status='APPLYING' then return exists(select 1 from coinops.strategy_bulk_engine_updates i
   where i.batch_id=p_batch and i.trading_engine_id=(a->>'trading_engine_id')::uuid and i.status='APPLYING');end if;
 -- Only the existing blocked-item path directly aggregates batch status. The
 -- canonical finish RPC owns successful completion and all financial edits.
 return p_status=case when exists(select 1 from coinops.strategy_bulk_engine_updates i
   where i.batch_id=p_batch and i.status='APPLIED') then 'PARTIAL' else 'BLOCKED_SAFE' end
   and exists(select 1 from coinops.strategy_bulk_engine_updates i where i.batch_id=p_batch
     and i.trading_engine_id=(a->>'trading_engine_id')::uuid and i.status='BLOCKED_SAFE');
end;
$$;

create function private.coordinator_owned_engine_row(p_engine uuid,p_tenant uuid,p_operator uuid,
  p_account uuid,p_product uuid,p_user uuid,p_quote text)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare a jsonb:=private.coordinator_write_context();
begin
 return (p_engine,p_tenant,p_operator,p_account,p_product,p_user,p_quote) is not distinct from
   ((a->>'trading_engine_id')::uuid,(a->>'tenant_id')::uuid,(a->>'operator_id')::uuid,
    (a->>'exchange_account_id')::uuid,(a->>'product_id')::uuid,
    (select o.user_id from coinops.operators o where o.id=(a->>'operator_id')::uuid),
    (select e.quote_asset from coinops.trading_engines e where e.id=(a->>'trading_engine_id')::uuid));
end;
$$;

-- SELECT grants are explicit. No credential/configuration connection tables,
-- Auth tables, private state, other products or legacy financial RPC is exposed.
grant select(id,product_id,tenant_id,user_id,status,kill_switch) on coinops.operators to coinops_coordinator_writer;
grant select(id,operator_id,display_name,status,is_legacy_default,kill_switch,executor_shard_id)
  on coinops.exchange_accounts to coinops_coordinator_writer;
grant select(id,operator_id,exchange_account_id,environment,symbol,base_asset,quote_asset,ath_reference_symbol,status,kill_switch,legacy_compatible,hard_cap_quote,config,created_at,updated_at,strategy_config_pending,executor_shard_id,order_owner_prefix,slot_count) on coinops.trading_engines to coinops_coordinator_writer;
grant select(operator_id,exchange_account_id,quote_asset,hard_cap_quote,created_at,updated_at) on coinops.account_quote_caps to coinops_coordinator_writer;
grant select(exchange_account_id,operator_id,contract,status,request_id,executor_version,required_shards,proofs,updated_at) on coinops.account_execution_policies to coinops_coordinator_writer;
grant select(client_order_id,exchange_account_id,operator_id,trading_engine_id,executor_shard_id,reserved_at,acknowledged_at,protection_orders) on coinops.account_order_budget_reservations to coinops_coordinator_writer;
grant select(id,product_id,tenant_id,user_id,environment,asset,config_version,gain_rate,normal_spacing_rate,post_ath_spacing_rate,next_gain_rate,next_normal_spacing_rate,next_post_ath_spacing_rate,next_config_version,regime,ath_price,previous_ath,ath_observed_at,ath_source,ath_verified_at,ath_history_candle_count,ath_floor_reference,ath_floor_source,ath_floor_defined_at,transition_key,transition_events,transition_observed_at,created_at,updated_at,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_ath_profiles to coinops_coordinator_writer;
grant select(id,profile_id,product_id,tenant_id,user_id,environment,asset,event_key,event_type,cycle_id,details,observed_at,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_ath_events to coinops_coordinator_writer;
grant select(id,product_id,tenant_id,user_id,asset,symbol,quote_asset,slot_count,monthly_target,configured_live_capital_brl,max_order_notional_brl,max_total_exposure_brl,compounding_enabled,single_active_entry,initial_market_enabled,local_reentry_enabled,kill_switch,live_enabled,config_version,created_at,updated_at,operator_id,exchange_account_id,trading_engine_id,max_total_exposure_quote,max_order_notional_quote,configured_live_capital_quote,slot_goal_policy) on coinops.robot_v1_live_preparations to coinops_coordinator_writer;
grant select(id,product_id,tenant_id,user_id,asset,symbol,status,anchor_price,slot_notional_brl,gain_rate,entry_spacing,entry_regime,config_version,config_snapshot,strategy_version,ath_transition_key,ath_period_key,previous_run_id,reset_idempotency_key,completed_at,last_reconciled_at,last_error,lease_owner,lease_until,created_at,updated_at,operator_id,exchange_account_id,trading_engine_id,quote_asset,slot_notional_quote,slot_count,reconciliation_checkpoint) on coinops.robot_v1_live_runs to coinops_coordinator_writer;
grant select(id,run_id,product_id,tenant_id,user_id,slot_number,entry_state,target_buy_price,entry_reference_price,operation_sequence,entry_origin,operational_rank,post_ath_group,post_ath_group_rank,position_quantity,position_committed_brl,missed_at,last_take_profit_price,last_credited_sell_client_order_id,created_at,updated_at,operator_id,exchange_account_id,trading_engine_id,quote_asset,position_committed_quote) on coinops.robot_v1_live_slots to coinops_coordinator_writer;
grant select(id,run_id,slot_id,product_id,tenant_id,user_id,slot_number,operation_sequence,side,purpose,revision,client_order_id,exchange_order_id,status,requested_quantity,requested_quote,price,reserved_notional_brl,executed_quantity,cumulative_quote,fee_base,fee_quote,fee_other,trades_reconciled,submission_guarded_at,strategy_decision_id,config_version,config_snapshot,created_at,updated_at,operator_id,exchange_account_id,trading_engine_id,quote_asset,reserved_notional_quote,account_order_unsent_receipt) on coinops.robot_v1_live_orders to coinops_coordinator_writer;
grant select(id,order_id,product_id,tenant_id,user_id,symbol,exchange_trade_id,quantity,quote_quantity,commission,commission_asset,commission_brl,fee_fx_source,fee_fx_observed_at,filled_at,collected_at,operator_id,exchange_account_id,trading_engine_id,quote_asset,commission_quote) on coinops.robot_v1_live_fills to coinops_coordinator_writer;
grant select(id,run_id,product_id,tenant_id,user_id,event_key,event_type,slot_number,details,observed_at,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_live_events to coinops_coordinator_writer;
grant select(id,product_id,tenant_id,user_id,asset,alert_key,severity,code,details,first_seen_at,last_seen_at,resolved_at,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_live_alerts to coinops_coordinator_writer;
grant select(id,product_id,tenant_id,user_id,environment,asset,decision_id,strategy_version,cycle_id,slot_id,operation_id,operation_sequence,action_type,target_price,target_notional,priority,reason,expected_next_state,observed_next_state,created_at,dispatched_at,exchange_ack_at,completed_at,result,error,latency_ms,root_cause,resolved_by_version,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_strategy_decisions to coinops_coordinator_writer;
grant select(id,product_id,tenant_id,user_id,operator_id,created_by,idempotency_key,request_payload,selected_count,admission_cursor,admission_failures,rollback_of,status,created_at,updated_at,applied_at) on coinops.strategy_bulk_batches to coinops_coordinator_writer;
grant select(id,batch_id,product_id,tenant_id,user_id,operator_id,exchange_account_id,trading_engine_id,run_id,profile_id,symbol,quote_asset,strategy_version_before,strategy_version_after,old_values,new_values,status,error_code,created_at,updated_at,applied_at,parameter_key,apply_policy,requires_order_reconciliation) on coinops.strategy_bulk_engine_updates to coinops_coordinator_writer;
grant select(id,batch_id,product_id,tenant_id,user_id,operator_id,exchange_account_id,trading_engine_id,symbol,quote_asset,slot_number,amount_quote,status,source,slot_state_at_creation,operation_sequence_at_creation,balance_before,created_at,applied_at,applied_operation_sequence,cancelled_at) on coinops.robot_v1_live_selective_contribution_allocations to coinops_coordinator_writer;
grant select(id,batch_id,product_id,tenant_id,user_id,operator_id,exchange_account_id,trading_engine_id,symbol,quote_asset,slot_number,physical_slot_id,amount_quote,gain_units,balance_before,balance_after,monthly_before,monthly_after,lifetime_before,lifetime_after,open_at_time,position_committed_quote,operation_sequence,period_key,created_at) on coinops.robot_v1_live_adjustment_items to coinops_coordinator_writer;
grant select(incident_id,shard_id,account_id,engine_id,market,incident_key,detected_condition,severity,state_before,state_after,actions_taken,opened_at,last_seen_at,last_recovery_attempt_at,resolved_at,recovery_duration_ms,result,error_code) on coinops.watchdog_incidents to coinops_coordinator_writer;

-- Each table receives a specific permissive policy plus a restrictive fence.
-- The latter also constrains any historical policy granted TO PUBLIC.
do $policies$
declare t text;predicate text;
begin
  for t,predicate in select * from (values
    ('operators','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('exchange_accounts','private.coordinator_operator_visible(operator_id)'),
    ('trading_engines','environment=''REAL'' and private.coordinator_operator_visible(operator_id)'),
    ('account_quote_caps','private.coordinator_operator_visible(operator_id)'),
    ('account_execution_policies','private.coordinator_operator_visible(operator_id)'),
    ('account_order_budget_reservations','private.coordinator_engine_visible(trading_engine_id)'),
    ('robot_v1_ath_profiles','environment=''REAL'' and tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_ath_events','environment=''REAL'' and tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_preparations','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_runs','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_slots','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_orders','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_fills','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_events','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_alerts','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_strategy_decisions','environment=''REAL'' and tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('strategy_bulk_batches','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('strategy_bulk_engine_updates','tenant_id=((select private.coordinator_request_principal())->>''tenant_id'')::uuid'),
    ('robot_v1_live_selective_contribution_allocations','private.coordinator_engine_visible(trading_engine_id)'),
    ('robot_v1_live_adjustment_items','private.coordinator_engine_visible(trading_engine_id)'),
    ('watchdog_incidents','private.coordinator_engine_visible(engine_id)')
  ) v(name,predicate) loop
    execute pg_catalog.format('create policy coordinator_read on coinops.%I for select to coinops_coordinator_writer using (%s)',t,predicate);
    execute pg_catalog.format('create policy coordinator_read_scope on coinops.%I as restrictive for select to coinops_coordinator_writer using (%s)',t,predicate);
  end loop;
end;
$policies$;

-- The legacy view is owner-executed and has no RLS. Expose a separate tenant
-- barrier rather than granting it directly or changing existing consumers.
create view coinops.coordinator_slot_gain_totals with(security_barrier=true) as
 select g.* from coinops.robot_v1_slot_gain_totals g
 where g.tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid
   and g.environment='REAL';
revoke all on coinops.coordinator_slot_gain_totals from public,anon,authenticated,service_role,coinops_executor_fence;
grant select on coinops.coordinator_slot_gain_totals to coinops_coordinator_writer;

-- Fresh account-budget probes resolve the connection on THIS shard. Expose
-- only the existing server-side binding evidence/reference, never vault data,
-- another shard's connection, or a mutating credential/onboarding surface.
create view coinops.coordinator_account_executor_connections with(security_barrier=true) as
 select c.operator_id,c.exchange_account_id,c.executor_shard_id,c.environment,c.credential_ref,c.status,c.validation_evidence
 from coinops.account_executor_connections c
 where private.coordinator_operator_visible(c.operator_id) and c.environment='REAL'
   and c.executor_shard_id=(select private.coordinator_request_principal())->>'shard_id';
create view coinops.coordinator_executor_shards with(security_barrier=true) as
 select s.id,s.egress_ipv4,s.enabled from coinops.executor_shards s
 where s.id=(select private.coordinator_request_principal())->>'shard_id';
revoke all on coinops.coordinator_account_executor_connections,coinops.coordinator_executor_shards
 from public,anon,authenticated,service_role,coinops_executor_fence;
grant select on coinops.coordinator_account_executor_connections,coinops.coordinator_executor_shards to coinops_coordinator_writer;

-- Identity, balances, quantities, fills, credits, capital and lease columns
-- are never directly writable. Those remain canonical RPCs under their locks.
grant update(kill_switch) on coinops.trading_engines to coinops_coordinator_writer;
grant update(kill_switch,monthly_target,updated_at) on coinops.robot_v1_live_preparations to coinops_coordinator_writer;
grant update(status,config_snapshot,ath_period_key,entry_regime,entry_spacing,config_version,ath_transition_key)
  on coinops.robot_v1_live_runs to coinops_coordinator_writer;
grant update(entry_state,entry_origin,missed_at,operation_sequence,operational_rank,post_ath_group,
  post_ath_group_rank,target_buy_price,entry_reference_price) on coinops.robot_v1_live_slots to coinops_coordinator_writer;
grant update(submission_guarded_at,status,trades_reconciled,reserved_notional_brl)
  on coinops.robot_v1_live_orders to coinops_coordinator_writer;
grant update(regime,ath_price,previous_ath,ath_observed_at,ath_source,transition_key,transition_events,
  transition_observed_at,ath_verified_at,ath_history_candle_count,config_version,gain_rate,normal_spacing_rate,
  post_ath_spacing_rate,next_config_version,next_gain_rate,next_normal_spacing_rate,next_post_ath_spacing_rate,updated_at)
  on coinops.robot_v1_ath_profiles to coinops_coordinator_writer;
grant update(status,error_code,updated_at) on coinops.strategy_bulk_engine_updates to coinops_coordinator_writer;
grant update(status,updated_at) on coinops.strategy_bulk_batches to coinops_coordinator_writer;
grant update(result,dispatched_at,completed_at,error,exchange_ack_at,observed_next_state,latency_ms)
  on coinops.robot_v1_strategy_decisions to coinops_coordinator_writer;
grant update(resolved_at,code,details,severity,first_seen_at,last_seen_at) on coinops.robot_v1_live_alerts to coinops_coordinator_writer;
grant update(actions_taken,last_recovery_attempt_at,last_seen_at,state_after,result)
  on coinops.watchdog_incidents to coinops_coordinator_writer;

grant insert(run_id,product_id,tenant_id,user_id,event_key,event_type,slot_number,details,observed_at,
  operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_live_events to coinops_coordinator_writer;
grant insert(profile_id,product_id,tenant_id,user_id,environment,asset,event_key,event_type,cycle_id,details,
  observed_at,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_ath_events to coinops_coordinator_writer;
grant insert(product_id,tenant_id,user_id,environment,asset,decision_id,strategy_version,cycle_id,slot_id,
  operation_id,operation_sequence,action_type,target_price,target_notional,priority,reason,expected_next_state,
  operator_id,exchange_account_id,trading_engine_id) on coinops.robot_v1_strategy_decisions to coinops_coordinator_writer;
grant insert(product_id,tenant_id,user_id,asset,alert_key,severity,code,details,first_seen_at,last_seen_at,
  resolved_at,operator_id,exchange_account_id,trading_engine_id,quote_asset) on coinops.robot_v1_live_alerts to coinops_coordinator_writer;

do $writes$
declare t text;predicate text;scope_expression text;
begin
  for t in select unnest(array['trading_engines','robot_v1_live_preparations','robot_v1_live_runs',
    'robot_v1_live_slots','robot_v1_live_orders','robot_v1_ath_profiles','robot_v1_strategy_decisions',
    'robot_v1_live_alerts','strategy_bulk_engine_updates','watchdog_incidents']) loop
    scope_expression:=case t when 'trading_engines' then 'id' when 'watchdog_incidents' then 'engine_id' else 'trading_engine_id' end;
    predicate:=pg_catalog.format('%s=((select private.coordinator_write_context())->>''trading_engine_id'')::uuid',scope_expression);
    execute pg_catalog.format('create policy coordinator_update on coinops.%I for update to coinops_coordinator_writer using (%s) with check (%s)',t,predicate,predicate);
    execute pg_catalog.format('create policy coordinator_update_scope on coinops.%I as restrictive for update to coinops_coordinator_writer using (%s) with check (%s)',t,predicate,predicate);
  end loop;
  for t in select unnest(array['robot_v1_live_events','robot_v1_ath_events','robot_v1_strategy_decisions','robot_v1_live_alerts']) loop
    predicate:='private.coordinator_owned_engine_row(trading_engine_id,tenant_id,operator_id,exchange_account_id,product_id,user_id,'
      ||case t when 'robot_v1_strategy_decisions' then '(select e.quote_asset from coinops.trading_engines e where e.id=trading_engine_id)' else 'quote_asset' end||')';
    if t in ('robot_v1_ath_events','robot_v1_strategy_decisions') then predicate:=predicate||' and environment=''REAL''';end if;
    if t='robot_v1_live_events' then
      predicate:=predicate||' and run_id=((select private.coordinator_write_context())->>''run_id'')::uuid';
    elsif t='robot_v1_ath_events' then
      predicate:=predicate||' and (cycle_id is null or cycle_id=((select private.coordinator_write_context())->>''run_id'')::uuid)'
        ||' and exists(select 1 from coinops.robot_v1_ath_profiles p where p.id=profile_id'
        ||' and p.trading_engine_id=((select private.coordinator_write_context())->>''trading_engine_id'')::uuid)';
    elsif t='robot_v1_strategy_decisions' then
      predicate:=predicate||' and cycle_id=((select private.coordinator_write_context())->>''run_id'')::uuid'
        ||' and (slot_id is null or exists(select 1 from coinops.robot_v1_live_slots s where s.id=slot_id'
        ||' and s.run_id=((select private.coordinator_write_context())->>''run_id'')::uuid))';
    end if;
    execute pg_catalog.format('create policy coordinator_insert on coinops.%I for insert to coinops_coordinator_writer with check (%s)',t,predicate);
    execute pg_catalog.format('create policy coordinator_insert_scope on coinops.%I as restrictive for insert to coinops_coordinator_writer with check (%s)',t,predicate);
  end loop;
end;
$writes$;

create policy coordinator_batch_update on coinops.strategy_bulk_batches for update to coinops_coordinator_writer
 using(private.coordinator_operator_visible(operator_id)) with check(private.coordinator_batch_status_allowed(id,status));
create policy coordinator_batch_update_scope on coinops.strategy_bulk_batches as restrictive for update to coinops_coordinator_writer
 using(tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid)
 with check(tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid and private.coordinator_batch_status_allowed(id,status));

-- A technical principal can never access the original RPCs directly. Typed
-- wrappers below validate every explicit entity against the current authority.
create function private.coordinator_assert_rpc_scope(p_run uuid default null,p_order uuid default null,
  p_slot uuid default null,p_item uuid default null,p_engine uuid default null,p_operator uuid default null,
  p_account uuid default null,p_lease_owner uuid default null,p_tenant uuid default null,p_shard text default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare a jsonb:=private.coordinator_write_context();v_engine uuid:=(a->>'trading_engine_id')::uuid;
begin
 if (p_engine is not null and p_engine<>v_engine)
   or (p_run is not null and p_run<>(a->>'run_id')::uuid)
   or (p_operator is not null and p_operator<>(a->>'operator_id')::uuid)
   or (p_account is not null and p_account<>(a->>'exchange_account_id')::uuid)
   or (p_tenant is not null and p_tenant<>(a->>'tenant_id')::uuid)
   or (p_shard is not null and p_shard<>a->>'shard_id')
   or (p_lease_owner is not null and p_lease_owner<>(a->>'owner_id')::uuid)
   or (p_order is not null and not exists(select 1 from coinops.robot_v1_live_orders o
     where o.id=p_order and o.run_id=(a->>'run_id')::uuid and o.trading_engine_id=v_engine))
   or (p_slot is not null and not exists(select 1 from coinops.robot_v1_live_slots s
     where s.id=p_slot and s.run_id=(a->>'run_id')::uuid and s.trading_engine_id=v_engine))
   or (p_item is not null and not exists(select 1 from coinops.strategy_bulk_engine_updates i
     where i.id=p_item and i.run_id=(a->>'run_id')::uuid and i.trading_engine_id=v_engine)) then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';
 end if;
 return a;
end;
$$;

-- Typed canonical wrappers: explicit signatures/calls, no reflection or dynamic SQL.
create function coinops.coordinator_reserve_account_order_budget(p_operator_id uuid,p_account_id uuid,p_engine_id uuid,p_client_order_id text,p_lease_owner uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result jsonb;
begin
 if p_operator_id is null or p_account_id is null or p_engine_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_operator=>p_operator_id,p_account=>p_account_id,p_engine=>p_engine_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.reserve_account_order_budget(p_operator_id,p_account_id,p_engine_id,p_client_order_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_reserve_account_order_budget(uuid,uuid,uuid,text,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_reserve_account_order_budget(uuid,uuid,uuid,text,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_acknowledge_account_order_budget(p_operator_id uuid,p_account_id uuid,p_engine_id uuid,p_client_order_id text,p_lease_owner uuid)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result boolean;
begin
 if p_operator_id is null or p_account_id is null or p_engine_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_operator=>p_operator_id,p_account=>p_account_id,p_engine=>p_engine_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.acknowledge_account_order_budget(p_operator_id,p_account_id,p_engine_id,p_client_order_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_acknowledge_account_order_budget(uuid,uuid,uuid,text,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_acknowledge_account_order_budget(uuid,uuid,uuid,text,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_claim_proven_unsent_account_order(p_operator_id uuid,p_account_id uuid,p_engine_id uuid,p_client_order_id text,p_lease_owner uuid,p_proof_nonce text)
returns timestamptz language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result timestamptz;
begin
 if p_operator_id is null or p_account_id is null or p_engine_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_operator=>p_operator_id,p_account=>p_account_id,p_engine=>p_engine_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.claim_proven_unsent_account_order(p_operator_id,p_account_id,p_engine_id,p_client_order_id,p_lease_owner,p_proof_nonce);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_claim_proven_unsent_account_order(uuid,uuid,uuid,text,uuid,text) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_claim_proven_unsent_account_order(uuid,uuid,uuid,text,uuid,text) to coinops_coordinator_writer;

create function coinops.coordinator_release_proven_unsent_account_order(p_operator_id uuid,p_account_id uuid,p_engine_id uuid,p_client_order_id text,p_lease_owner uuid,p_dispatched_at timestamptz,p_proof jsonb)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result boolean;
begin
 if p_operator_id is null or p_account_id is null or p_engine_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_operator=>p_operator_id,p_account=>p_account_id,p_engine=>p_engine_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.release_proven_unsent_account_order(p_operator_id,p_account_id,p_engine_id,p_client_order_id,p_lease_owner,p_dispatched_at,p_proof);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_release_proven_unsent_account_order(uuid,uuid,uuid,text,uuid,timestamptz,jsonb) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_release_proven_unsent_account_order(uuid,uuid,uuid,text,uuid,timestamptz,jsonb) to coinops_coordinator_writer;

create function coinops.coordinator_prepare_robot_v1_live_order(p_run_id uuid,p_slot_id uuid,p_side text,p_purpose text,p_revision integer,p_client_order_id text,p_quantity numeric,p_quote numeric,p_price numeric,p_decision_id text,p_lease_owner uuid)
returns coinops.robot_v1_live_orders language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result coinops.robot_v1_live_orders;
begin
 if p_run_id is null or p_slot_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_slot=>p_slot_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.prepare_robot_v1_live_order(p_run_id,p_slot_id,p_side,p_purpose,p_revision,p_client_order_id,p_quantity,p_quote,p_price,p_decision_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_prepare_robot_v1_live_order(uuid,uuid,text,text,integer,text,numeric,numeric,numeric,text,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_prepare_robot_v1_live_order(uuid,uuid,text,text,integer,text,numeric,numeric,numeric,text,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_sync_robot_v1_live_order(p_order_id uuid,p_exchange_order_id text,p_status text,p_executed_quantity numeric,p_cumulative_quote numeric,p_trades jsonb,p_bnb_brl_price numeric,p_bnb_brl_observed_at timestamptz,p_lease_owner uuid)
returns coinops.robot_v1_live_orders language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result coinops.robot_v1_live_orders;
begin
 if p_order_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_order=>p_order_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.sync_robot_v1_live_order(p_order_id,p_exchange_order_id,p_status,p_executed_quantity,p_cumulative_quote,p_trades,p_bnb_brl_price,p_bnb_brl_observed_at,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_sync_robot_v1_live_order(uuid,text,text,numeric,numeric,jsonb,numeric,timestamptz,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_sync_robot_v1_live_order(uuid,text,text,numeric,numeric,jsonb,numeric,timestamptz,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_authorized_partial_entry_recovery(p_order_id uuid,p_lease_owner uuid)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result boolean;
begin
 if p_order_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_order=>p_order_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.authorized_partial_entry_recovery(p_order_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_authorized_partial_entry_recovery(uuid,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_authorized_partial_entry_recovery(uuid,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_finalize_live_market_entry_reference(p_order_id uuid,p_price_tick numeric,p_lease_owner uuid)
returns numeric language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result numeric;
begin
 if p_order_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_order=>p_order_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.finalize_live_market_entry_reference(p_order_id,p_price_tick,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_finalize_live_market_entry_reference(uuid,numeric,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_finalize_live_market_entry_reference(uuid,numeric,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_credit_robot_v1_live_closed_slot(p_run_id uuid,p_slot_id uuid,p_operation_sequence integer,p_tp_client_order_id text,p_quantity_step numeric,p_lease_owner uuid)
returns coinops.robot_v1_live_slot_accounts language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result coinops.robot_v1_live_slot_accounts;
begin
 if p_run_id is null or p_slot_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_slot=>p_slot_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.credit_robot_v1_live_closed_slot(p_run_id,p_slot_id,p_operation_sequence,p_tp_client_order_id,p_quantity_step,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_credit_robot_v1_live_closed_slot(uuid,uuid,integer,text,numeric,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_credit_robot_v1_live_closed_slot(uuid,uuid,integer,text,numeric,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_finish_strategy_bulk_engine_update(p_item_id uuid,p_lease_owner uuid)
returns void language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);
begin
 if p_item_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_item=>p_item_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 perform coinops.finish_strategy_bulk_engine_update(p_item_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_finish_strategy_bulk_engine_update(uuid,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_finish_strategy_bulk_engine_update(uuid,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_restart_robot_v1_live_cycle(p_old_run_id uuid,p_reset_key text,p_anchor_price numeric,p_gain_rate numeric,p_entry_spacing numeric,p_regime text,p_config_version integer,p_config_snapshot jsonb,p_transition_key text,p_period_key text,p_plans jsonb,p_lease_owner uuid)
returns coinops.robot_v1_live_runs language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result coinops.robot_v1_live_runs;
begin
 if p_old_run_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_old_run_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.restart_robot_v1_live_cycle(p_old_run_id,p_reset_key,p_anchor_price,p_gain_rate,p_entry_spacing,p_regime,p_config_version,p_config_snapshot,p_transition_key,p_period_key,p_plans,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_restart_robot_v1_live_cycle(uuid,text,numeric,numeric,numeric,text,integer,jsonb,text,text,jsonb,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_restart_robot_v1_live_cycle(uuid,text,numeric,numeric,numeric,text,integer,jsonb,text,text,jsonb,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_record_live_reconciliation_checkpoint(p_run_id uuid,p_lease_owner uuid,p_phase text,p_quantity_step numeric)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result jsonb;
begin
 if p_run_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.record_live_reconciliation_checkpoint(p_run_id,p_lease_owner,p_phase,p_quantity_step);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_record_live_reconciliation_checkpoint(uuid,uuid,text,numeric) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_record_live_reconciliation_checkpoint(uuid,uuid,text,numeric) to coinops_coordinator_writer;

create function coinops.coordinator_align_live_recovery_order_cap(p_run_id uuid,p_slot_id uuid,p_expected_cap numeric,p_target_cap numeric,p_engine_cap numeric,p_account_cap numeric,p_lease_owner uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result jsonb;
begin
 if p_run_id is null or p_slot_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_slot=>p_slot_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.align_live_recovery_order_cap(p_run_id,p_slot_id,p_expected_cap,p_target_cap,p_engine_cap,p_account_cap,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_align_live_recovery_order_cap(uuid,uuid,numeric,numeric,numeric,numeric,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_align_live_recovery_order_cap(uuid,uuid,numeric,numeric,numeric,numeric,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_allocate_live_monthly_entry_levels(p_run_id uuid,p_lease_owner uuid,p_plan_id text,p_period text,p_expected jsonb,p_assignments jsonb,p_context jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result jsonb;
begin
 if p_run_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.allocate_live_monthly_entry_levels(p_run_id,p_lease_owner,p_plan_id,p_period,p_expected,p_assignments,p_context);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_allocate_live_monthly_entry_levels(uuid,uuid,text,text,jsonb,jsonb,jsonb) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_allocate_live_monthly_entry_levels(uuid,uuid,text,text,jsonb,jsonb,jsonb) to coinops_coordinator_writer;

create function coinops.coordinator_adopt_cumulative_slot_goal(p_run_id uuid,p_lease_owner uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result jsonb;
begin
 if p_run_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.adopt_cumulative_slot_goal(p_run_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_adopt_cumulative_slot_goal(uuid,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_adopt_cumulative_slot_goal(uuid,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_prepare_live_partial_entry_recovery(p_run_id uuid,p_slot_id uuid,p_revision integer,p_client_order_id text,p_decision_id text,p_lease_owner uuid)
returns coinops.robot_v1_live_orders language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result coinops.robot_v1_live_orders;
begin
 if p_run_id is null or p_slot_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_run_id,p_slot=>p_slot_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.prepare_live_partial_entry_recovery(p_run_id,p_slot_id,p_revision,p_client_order_id,p_decision_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_prepare_live_partial_entry_recovery(uuid,uuid,integer,text,text,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_prepare_live_partial_entry_recovery(uuid,uuid,integer,text,text,uuid) to coinops_coordinator_writer;

create function coinops.coordinator_preview_account_order_budget(p_operator_id uuid,p_account_id uuid,p_new_orders integer,p_symbol_counts jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result jsonb;
begin
 if p_operator_id is null or p_account_id is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_operator=>p_operator_id,p_account=>p_account_id);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.preview_account_order_budget(p_operator_id,p_account_id,p_new_orders,p_symbol_counts);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_preview_account_order_budget(uuid,uuid,integer,jsonb) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_preview_account_order_budget(uuid,uuid,integer,jsonb) to coinops_coordinator_writer;

create function coinops.coordinator_read_live_ledger_snapshot_compact_v4(p_run_id uuid,p_tenant_id uuid,
 p_engine_id uuid,p_known_dictionary_sha256 text default null)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare a jsonb:=private.coordinator_read_context();v_result jsonb;
 v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);
begin
 if (p_run_id,p_tenant_id,p_engine_id) is distinct from
   ((a->>'run_id')::uuid,(a->>'tenant_id')::uuid,(a->>'trading_engine_id')::uuid)
   then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.read_live_ledger_snapshot_compact_v4(p_run_id,p_tenant_id,p_engine_id,p_known_dictionary_sha256);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_read_live_ledger_snapshot_compact_v4(uuid,uuid,uuid,text)
 from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_read_live_ledger_snapshot_compact_v4(uuid,uuid,uuid,text) to coinops_coordinator_writer;

create function coinops.coordinator_read_executor_engine_binding(p_tenant_id uuid,p_operator_id uuid,p_account_id uuid,p_engine_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare p jsonb:=private.coordinator_request_principal();v_result jsonb;
 v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);
begin
 if p_tenant_id is distinct from (p->>'tenant_id')::uuid or not exists(
   select 1 from coinops.trading_engines e join coinops.operators o on o.id=e.operator_id
   where e.id=p_engine_id and e.operator_id=p_operator_id and e.exchange_account_id=p_account_id
     and o.tenant_id=p_tenant_id and e.executor_shard_id=p->>'shard_id' and e.environment='REAL') then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.read_executor_engine_binding(p_tenant_id,p_operator_id,p_account_id,p_engine_id);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;
revoke all on function coinops.coordinator_read_executor_engine_binding(uuid,uuid,uuid,uuid)
 from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_read_executor_engine_binding(uuid,uuid,uuid,uuid) to coinops_coordinator_writer;

-- Probe leases are account-global. A private binding made in the SAME acquire
-- transaction prevents another shard from releasing a known sibling nonce.
create table private.coordinator_probe_claims(
 lease_owner uuid primary key,auth_uid uuid not null,operator_id uuid not null,exchange_account_id uuid not null,
 trading_engine_id uuid not null,generation bigint not null,expires_at timestamptz not null
);
alter table private.coordinator_probe_claims enable row level security;
alter table private.coordinator_probe_claims force row level security;
revoke all on private.coordinator_probe_claims from public,anon,authenticated,service_role,
 coinops_coordinator_writer,coinops_executor_fence;

create function coinops.coordinator_acquire_account_order_budget_probe(p_operator_id uuid,p_account_id uuid,p_lease_owner uuid)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare a jsonb;v_result boolean;v_uid uuid:=auth.uid();v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);
begin
 if p_operator_id is null or p_account_id is null or p_lease_owner is null then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 a:=private.coordinator_assert_rpc_scope(p_operator=>p_operator_id,p_account=>p_account_id);
 if exists(select 1 from private.coordinator_probe_claims c where c.lease_owner=p_lease_owner
   and (c.auth_uid,c.trading_engine_id,c.generation) is distinct from
     (v_uid,(a->>'trading_engine_id')::uuid,(a->>'generation')::bigint)) then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.acquire_account_order_budget_probe(p_operator_id,p_account_id,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 if v_result then
   -- Bounded cleanup only on real probe work; never another cron or a timer.
   delete from private.coordinator_probe_claims where lease_owner in (
     select c.lease_owner from private.coordinator_probe_claims c where c.expires_at<pg_catalog.clock_timestamp()
     order by c.expires_at limit 100);
   insert into private.coordinator_probe_claims values(p_lease_owner,v_uid,p_operator_id,p_account_id,
     (a->>'trading_engine_id')::uuid,(a->>'generation')::bigint,pg_catalog.clock_timestamp()+interval '2 minutes')
   on conflict(lease_owner) do update set expires_at=excluded.expires_at;
 end if;
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;

create function private.coordinator_assert_probe_owner(p_operator uuid,p_account uuid,p_lease uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare a jsonb:=private.coordinator_assert_rpc_scope(p_operator=>p_operator,p_account=>p_account);
begin
 if p_operator is null or p_account is null or p_lease is null or not exists(
   select 1 from private.coordinator_probe_claims c where c.lease_owner=p_lease and c.auth_uid=auth.uid()
     and c.operator_id=p_operator and c.exchange_account_id=p_account
     and c.trading_engine_id=(a->>'trading_engine_id')::uuid and c.generation=(a->>'generation')::bigint
     and c.expires_at>pg_catalog.clock_timestamp()) then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 return a;
end;
$$;

create function coinops.coordinator_record_account_order_budget_sample(p_operator_id uuid,p_account_id uuid,p_lease_owner uuid,
 p_shard_id text,p_observed_at timestamptz,p_server_time_ms bigint,p_intervals jsonb,p_symbol_limits jsonb,p_restrictions jsonb,p_exchange_limits jsonb)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare a jsonb;v_result boolean;v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);
begin
 a:=private.coordinator_assert_probe_owner(p_operator_id,p_account_id,p_lease_owner);
 if p_shard_id is distinct from a->>'shard_id' then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.record_account_order_budget_sample(p_operator_id,p_account_id,p_lease_owner,p_shard_id,p_observed_at,
   p_server_time_ms,p_intervals,p_symbol_limits,p_restrictions,p_exchange_limits);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 if v_result then delete from private.coordinator_probe_claims where lease_owner=p_lease_owner;end if;
 return v_result;
exception when others then
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);raise;
end;
$$;

-- Adapter maps ONLY the known PATCH probe-release shape to this RPC. There
-- is no UPDATE grant on the original account-global probe lease table.
create function coinops.coordinator_release_account_order_budget_probe(p_operator_id uuid,p_account_id uuid,p_lease_owner uuid)
returns boolean language plpgsql volatile security definer set search_path='' as $$
begin
 perform private.coordinator_assert_probe_owner(p_operator_id,p_account_id,p_lease_owner);
 update coinops.account_order_budget_probe_leases set expires_at=pg_catalog.clock_timestamp()
   where operator_id=p_operator_id and exchange_account_id=p_account_id and lease_owner=p_lease_owner;
 delete from private.coordinator_probe_claims where lease_owner=p_lease_owner;
 return true;
end;
$$;
revoke all on function coinops.coordinator_acquire_account_order_budget_probe(uuid,uuid,uuid),
 coinops.coordinator_record_account_order_budget_sample(uuid,uuid,uuid,text,timestamptz,bigint,jsonb,jsonb,jsonb,jsonb),
 coinops.coordinator_release_account_order_budget_probe(uuid,uuid,uuid)
 from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_acquire_account_order_budget_probe(uuid,uuid,uuid),
 coinops.coordinator_record_account_order_budget_sample(uuid,uuid,uuid,text,timestamptz,bigint,jsonb,jsonb,jsonb,jsonb),
 coinops.coordinator_release_account_order_budget_probe(uuid,uuid,uuid) to coinops_coordinator_writer;

-- These helpers are referenced by stored policies, not exposed through an
-- API schema. USAGE on private remains ungranted. No legacy grants are widened.
revoke all on function private.assert_live_coordinator_auth_principal(text,uuid,text),
 private.coinops_coordinator_assert_principal(text,uuid,text),private.coordinator_request_principal(),
 private.coordinator_operator_visible(uuid),private.coordinator_engine_visible(uuid),
 private.coordinator_write_context(),private.coordinator_read_context(),
 private.coordinator_owned_engine_row(uuid,uuid,uuid,uuid,uuid,uuid,text),
 private.coordinator_batch_status_allowed(uuid,text),
 private.coordinator_assert_rpc_scope(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text),
 private.coordinator_assert_probe_owner(uuid,uuid,uuid)
 from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function private.coordinator_request_principal(),private.coordinator_operator_visible(uuid),
 private.coordinator_engine_visible(uuid),private.coordinator_write_context(),
 private.coordinator_owned_engine_row(uuid,uuid,uuid,uuid,uuid,uuid,text),
 private.coordinator_batch_status_allowed(uuid,text) to coinops_coordinator_writer;

create function coinops.coordinator_partition_readiness(p_tenant_id uuid,p_shard_id text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare p jsonb:=private.coordinator_request_principal();v_enabled boolean;v_engines int;v_assigned int;v_ids jsonb;
begin
 if (p_tenant_id::text,p_shard_id) is distinct from (p->>'tenant_id',p->>'shard_id') then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 select enabled into v_enabled from coinops.executor_shards where id=p_shard_id;
 select count(*)::int,count(*) filter(where a.assigned_source='NODE_COORDINATOR')::int,
   coalesce(jsonb_agg(e.id order by e.id) filter(where a.assigned_source='NODE_COORDINATOR'),'[]'::jsonb)
 into v_engines,v_assigned,v_ids from coinops.trading_engines e join coinops.operators o on o.id=e.operator_id
 left join coinops.live_coordinator_authorities a on a.trading_engine_id=e.id
 where o.tenant_id=p_tenant_id and o.status='ACTIVE' and e.executor_shard_id=p_shard_id
   and e.environment='REAL' and e.status='ACTIVE';
 return pg_catalog.jsonb_build_object('protocol',1,'role','coinops_coordinator_writer',
   'authority_software_protocol',1,'tenant_id',p_tenant_id,'shard_id',p_shard_id,'environment','REAL',
   'enabled_shard',coalesce(v_enabled,false),'enabled_engine_count',v_engines,'node_assigned_engine_count',v_assigned,
   'node_assigned_engine_ids',v_ids,
   'observed_at',pg_catalog.clock_timestamp());
end;
$$;
revoke all on function coinops.coordinator_partition_readiness(uuid,text) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_partition_readiness(uuid,text) to coinops_coordinator_writer;

create function coinops.coordinator_read_live_coordinator_assignment(p_scope jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare p jsonb:=private.coordinator_request_principal();a coinops.live_coordinator_authorities%rowtype;
begin
 if (p_scope->>'tenant_id',p_scope->>'shard_id') is distinct from (p->>'tenant_id',p->>'shard_id')
   or not exists(select 1 from coinops.trading_engines e join coinops.operators o on o.id=e.operator_id
     where e.id=(p_scope->>'trading_engine_id')::uuid and o.tenant_id=(p->>'tenant_id')::uuid
       and e.executor_shard_id=p->>'shard_id' and e.environment='REAL') then
   raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 select * into a from coinops.live_coordinator_authorities where trading_engine_id=(p_scope->>'trading_engine_id')::uuid;
 if found then return private.coinops_coordinator_payload(a);end if;
 return null;
end;
$$;
revoke all on function coinops.coordinator_read_live_coordinator_assignment(jsonb) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_read_live_coordinator_assignment(jsonb) to coinops_coordinator_writer;

-- Control-plane registry only. This never creates Auth users, issues a token,
-- acquires trading authority, changes a strategy or accesses an executor vault.
create table private.coordinator_principal_audit(
 id bigint generated always as identity primary key,request_id uuid not null unique,
 auth_uid uuid not null,kind text not null,tenant_id uuid not null,shard_id text not null,
 environment text not null check(environment='REAL'),before_status text,after_status text not null,
 action text not null check(action in ('ENROLLED','STATUS_CHANGED','NOOP')),
 changed_at timestamptz not null default pg_catalog.clock_timestamp()
);
alter table private.coordinator_principal_audit enable row level security;
alter table private.coordinator_principal_audit force row level security;
revoke all on private.coordinator_principal_audit from public,anon,authenticated,service_role,
 coinops_coordinator_writer,coinops_executor_fence;

create function coinops.read_coordinator_principal(p_auth_uid uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare p private.coordinator_principals%rowtype;
begin
 if pg_catalog.current_setting('role',true) is distinct from 'service_role'
   or auth.role() is distinct from 'service_role' then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_CONTROL_DENIED' using errcode='42501';end if;
 select * into p from private.coordinator_principals where auth_uid=p_auth_uid;
 if not found then return null;end if;
 return pg_catalog.jsonb_build_object('protocol',1,'auth_uid',p.auth_uid,'kind',p.kind,'tenant_id',p.tenant_id,
   'shard_id',p.shard_id,'environment',p.environment,'status',p.status,'created_at',p.created_at);
end;
$$;

create function coinops.read_coordinator_provisioning_target(p_tenant_id uuid,p_shard_id text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare s coinops.executor_shards%rowtype;
begin
 if pg_catalog.current_setting('role',true) is distinct from 'service_role' or auth.role() is distinct from 'service_role' then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_CONTROL_DENIED' using errcode='42501';end if;
 if p_tenant_id is null or not exists(select 1 from coinops.operators o join public.products product on product.id=o.product_id
   where o.tenant_id=p_tenant_id and o.status='ACTIVE' and product.code='coinops') then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_TARGET_INVALID' using errcode='42501';end if;
 select * into s from coinops.executor_shards where id=p_shard_id and enabled;
 if not found then raise exception 'COINOPS_COORDINATOR_PRINCIPAL_TARGET_INVALID' using errcode='42501';end if;
 return pg_catalog.jsonb_build_object('protocol',1,'principal_control_protocol',1,'project_ref','otdfpmsegjxpqrzisfmi',
  'schema','coinops','environment','REAL','tenant_id',p_tenant_id,'shard_id',s.id,
  'egress_ipv4',pg_catalog.split_part(s.egress_ipv4::text,'/',1),'enabled',s.enabled);
end;
$$;

create function coinops.control_coordinator_principal(p_auth_uid uuid,p_kind text,p_tenant_id uuid,p_shard_id text,p_status text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare p private.coordinator_principals%rowtype;u auth.users%rowtype;v_exists boolean;v_changed boolean;
 v_role text;v_meta jsonb;v_request uuid;v_raw_request text;v_headers jsonb;
 previous private.coordinator_principal_audit%rowtype;v_had_request boolean;
begin
 if pg_catalog.current_setting('role',true) is distinct from 'service_role'
   or auth.role() is distinct from 'service_role' then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_CONTROL_DENIED' using errcode='42501';end if;
 if p_auth_uid is null or p_tenant_id is null or p_kind is null or p_kind not in ('COORDINATOR','EXECUTOR_FENCE')
   or p_status is null or p_status not in ('ACTIVE','DISABLED') or p_shard_id is null
   or p_shard_id!~'^executor-[0-9]{2,}$' then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_INPUT_INVALID' using errcode='22023';end if;
 v_headers:=coalesce(nullif(pg_catalog.current_setting('request.headers',true),''),'{}')::jsonb;
 v_raw_request:=v_headers->>'x-coinops-principal-request-id';v_had_request:=v_raw_request is not null;
 begin v_request:=case when v_had_request then v_raw_request::uuid else gen_random_uuid() end;
 exception when invalid_text_representation then raise exception 'COINOPS_COORDINATOR_PRINCIPAL_REQUEST_INVALID' using errcode='22023';end;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('coinops-principal:'||p_kind||':'||p_tenant_id::text||':'||p_shard_id,0));
 select * into p from private.coordinator_principals where auth_uid=p_auth_uid for update;v_exists:=found;
 if v_exists and (p.kind,p.tenant_id,p.shard_id,p.environment) is distinct from (p_kind,p_tenant_id,p_shard_id,'REAL') then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_BINDING_IMMUTABLE' using errcode='42501';end if;
 if v_had_request then
   select * into previous from private.coordinator_principal_audit where request_id=v_request;
   if found then
     if (previous.auth_uid,previous.kind,previous.tenant_id,previous.shard_id,previous.after_status)
       is distinct from (p_auth_uid,p_kind,p_tenant_id,p_shard_id,p_status) then
       raise exception 'COINOPS_COORDINATOR_PRINCIPAL_REPLAY_MISMATCH' using errcode='42501';end if;
     if not v_exists then raise exception 'COINOPS_COORDINATOR_PRINCIPAL_STATE_MISSING' using errcode='42501';end if;
     -- An old ACTIVE retry after a later DISABLED operation never reactivates.
     return coinops.read_coordinator_principal(p_auth_uid)||pg_catalog.jsonb_build_object('changed',false,'replayed',true,'applied_status',previous.after_status);
   end if;
 end if;
 -- Revocation remains possible after an Auth deletion/ban or disabled shard.
 -- It grants no authority and cannot retarget the previously validated binding.
 if not (v_exists and p_status='DISABLED') then
   if not exists(select 1 from coinops.executor_shards s where s.id=p_shard_id and s.enabled)
     or not exists(select 1 from coinops.operators o join public.products product on product.id=o.product_id
       where o.tenant_id=p_tenant_id and o.status='ACTIVE' and product.code='coinops') then
     raise exception 'COINOPS_COORDINATOR_PRINCIPAL_TARGET_INVALID' using errcode='42501';end if;
   v_role:=case p_kind when 'COORDINATOR' then 'coinops_coordinator_writer' else 'coinops_executor_fence' end;
   v_meta:=pg_catalog.jsonb_build_object('kind',p_kind,'tenant_id',p_tenant_id,'shard_id',p_shard_id,'environment','REAL','protocol',1);
   select * into u from auth.users where id=p_auth_uid;
   if not found or u.role is distinct from v_role or u.aud is distinct from 'authenticated'
     or u.raw_app_meta_data->'coinops_machine' is distinct from v_meta
     or coalesce(u.raw_user_meta_data,'{}'::jsonb)?'onplay_product'
     or u.deleted_at is not null or u.email_confirmed_at is null
     or u.banned_until>pg_catalog.clock_timestamp()
     or exists(select 1 from coinops.operators o where o.user_id=p_auth_uid)
     or exists(select 1 from coinops.viewer_access v where v.user_id=p_auth_uid) then
     raise exception 'COINOPS_COORDINATOR_PRINCIPAL_AUTH_BINDING_INVALID' using errcode='42501';end if;
 end if;
 if not v_exists and exists(select 1 from private.coordinator_principals bound
   where (bound.kind,bound.tenant_id,bound.shard_id,bound.environment)=(p_kind,p_tenant_id,p_shard_id,'REAL')) then
   raise exception 'COINOPS_COORDINATOR_PRINCIPAL_PARTITION_BOUND' using errcode='42501';end if;
 v_changed:=not v_exists or p.status<>p_status;
 if not v_exists then
   insert into private.coordinator_principals(auth_uid,kind,tenant_id,shard_id,status)
    values(p_auth_uid,p_kind,p_tenant_id,p_shard_id,p_status);
 elsif v_changed then update private.coordinator_principals set status=p_status where auth_uid=p_auth_uid;
 end if;
 if v_changed or v_had_request then
   insert into private.coordinator_principal_audit(request_id,auth_uid,kind,tenant_id,shard_id,environment,before_status,after_status,action)
    values(v_request,p_auth_uid,p_kind,p_tenant_id,p_shard_id,'REAL',case when v_exists then p.status end,p_status,
      case when not v_exists then 'ENROLLED' when v_changed then 'STATUS_CHANGED' else 'NOOP' end);
 end if;
 return coinops.read_coordinator_principal(p_auth_uid)||pg_catalog.jsonb_build_object('changed',v_changed,'replayed',false);
end;
$$;
revoke all on function coinops.read_coordinator_principal(uuid),coinops.read_coordinator_provisioning_target(uuid,text),
 coinops.control_coordinator_principal(uuid,text,uuid,text,text)
 from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function coinops.read_coordinator_principal(uuid),coinops.read_coordinator_provisioning_target(uuid,text),
 coinops.control_coordinator_principal(uuid,text,uuid,text,text)
 to service_role;

notify pgrst,'reload schema';
commit;

