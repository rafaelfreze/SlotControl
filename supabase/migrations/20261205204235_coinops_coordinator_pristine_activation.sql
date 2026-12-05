-- CoinOps / OnPlay Platform otdfpmsegjxpqrzisfmi / coinops.
-- Activate and assign a first, pristine cycle in the same transaction. Existing
-- engines must still use the evidence-backed ENROLL and handoff protocol.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function coinops.activate_and_enroll_live_coordinator(
  p_run_id uuid,p_tenant_id uuid,p_engine_id uuid,p_shard_id text
) returns coinops.robot_v1_live_runs language plpgsql security definer set search_path='' as $$
declare
  v_run coinops.robot_v1_live_runs%rowtype;
  v_assignment coinops.live_coordinator_authorities%rowtype;
begin
  perform private.coinops_coordinator_assert_principal('service_role',p_tenant_id,p_shard_id);
  select r.* into v_run from coinops.robot_v1_live_runs r
    where r.id=p_run_id and r.tenant_id=p_tenant_id and r.trading_engine_id=p_engine_id for update;
  if not found or not exists (
    select 1 from coinops.trading_engines e
    join coinops.executor_shards s on s.id=e.executor_shard_id and s.enabled
    join coinops.operators o on o.id=e.operator_id and o.tenant_id=p_tenant_id
      and o.user_id=v_run.user_id and o.product_id=v_run.product_id and o.status='ACTIVE'
    where e.id=p_engine_id and e.executor_shard_id=p_shard_id and e.status='ACTIVE'
      and e.environment='REAL' and e.operator_id=v_run.operator_id
      and e.exchange_account_id=v_run.exchange_account_id and e.symbol=v_run.symbol and e.quote_asset=v_run.quote_asset
  ) then raise exception 'COINOPS_COORDINATOR_NEW_ACTIVATION_SCOPE_DENIED' using errcode='42501'; end if;

  -- Match the first-assignment lock used by legacy enrollment. The write
  -- guard takes the shared lock even for an engine with no assignment yet.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('coinops-live-coordinator:'||p_engine_id::text,0));
  select * into v_assignment from coinops.live_coordinator_authorities a
    where a.trading_engine_id=p_engine_id for update;
  if found then
    if v_run.status='ACTIVE' and (v_assignment.tenant_id,v_assignment.shard_id)=(p_tenant_id,p_shard_id) then
      return v_run;
    end if;
    raise exception 'COINOPS_COORDINATOR_NEW_ACTIVATION_ALREADY_ASSIGNED';
  end if;

  if v_run.status<>'PREPARING' or v_run.previous_run_id is not null or v_run.last_error is not null
    or v_run.last_reconciled_at is not null or v_run.reconciliation_checkpoint is not null
    or v_run.lease_owner is not null or v_run.lease_until is not null
    or exists(select 1 from coinops.robot_v1_live_runs r where r.trading_engine_id=p_engine_id and r.id<>p_run_id)
    or not exists(select 1 from coinops.robot_v1_live_events ev where ev.trading_engine_id=p_engine_id
      and ev.tenant_id=p_tenant_id and ev.run_id=p_run_id and ev.event_type='RUN_PREPARED')
    or exists(select 1 from coinops.robot_v1_live_slots sl where sl.run_id=p_run_id and
      ((sl.tenant_id,sl.trading_engine_id,sl.operator_id,sl.exchange_account_id,sl.product_id,sl.user_id)
        is distinct from (p_tenant_id,p_engine_id,v_run.operator_id,v_run.exchange_account_id,v_run.product_id,v_run.user_id)
      or sl.entry_state is distinct from 'PLANNED' or sl.operation_sequence is distinct from 1
      or sl.position_quantity is distinct from 0::numeric or sl.position_committed_brl is distinct from 0::numeric))
    or exists(select 1 from coinops.robot_v1_live_orders x where x.trading_engine_id=p_engine_id or x.run_id=p_run_id)
    or exists(select 1 from coinops.robot_v1_live_fills x where x.trading_engine_id=p_engine_id)
    or exists(select 1 from coinops.robot_v1_strategy_decisions x where x.trading_engine_id=p_engine_id and x.environment='REAL')
    or exists(select 1 from coinops.robot_v1_monthly_slot_gains x where x.trading_engine_id=p_engine_id and x.environment='REAL')
    or exists(select 1 from coinops.robot_v1_live_slot_accounts x where x.trading_engine_id=p_engine_id and x.gain_count is distinct from 0)
    or exists(select 1 from coinops.strategy_bulk_engine_updates x where x.trading_engine_id=p_engine_id
      and x.status in ('PENDING','APPLYING','BLOCKED_SAFE'))
  then raise exception 'COINOPS_COORDINATOR_NEW_ACTIVATION_NOT_PRISTINE'; end if;

  if not exists(select 1 from coinops.executor_capacity_admissions a where a.engine_id=p_engine_id
    and a.shard_id=p_shard_id and a.environment='REAL' and a.expires_at>pg_catalog.clock_timestamp()
    and a.reserved_weight>0) then raise exception 'COINOPS_COORDINATOR_NEW_ACTIVATION_RESERVATION_REQUIRED'; end if;

  -- The canonical SQL still checks capital, configuration, ownership, gates
  -- and certified slot workload. Call before assigning, so the preparation
  -- transition and its immutable event can write under the new-engine lock.
  v_run := coinops.activate_robot_v1_live_cycle(p_run_id);
  if v_run.status is distinct from 'ACTIVE' or v_run.id is distinct from p_run_id then
    raise exception 'COINOPS_COORDINATOR_NEW_ACTIVATION_FAILED';
  end if;
  insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state)
    values(p_engine_id,p_tenant_id,p_shard_id,'NODE_COORDINATOR','IDLE');
  return v_run;
end;
$$;

revoke all on function coinops.activate_and_enroll_live_coordinator(uuid,uuid,uuid,text)
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function coinops.activate_and_enroll_live_coordinator(uuid,uuid,uuid,text) to service_role;
notify pgrst,'reload schema';
commit;
