-- CoinOps / OnPlay Platform otdfpmsegjxpqrzisfmi / coinops. Read-only report.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function coinops.read_coordinator_authority_report(p_tenant_id uuid,p_product_id uuid,
  p_user_id uuid,p_operator_id uuid,p_engine_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_result jsonb;v_observed_at timestamptz:=pg_catalog.statement_timestamp();
begin
  if pg_catalog.current_setting('role',true) is distinct from 'service_role'
    or p_engine_ids is null or cardinality(p_engine_ids)>100
    or cardinality(p_engine_ids)<>(select count(distinct id) from unnest(p_engine_ids) requested(id))
    or not exists(select 1 from coinops.operators o where o.id=p_operator_id and o.product_id=p_product_id
      and o.tenant_id=p_tenant_id and o.user_id=p_user_id and o.status='ACTIVE')
    or exists(select 1 from unnest(p_engine_ids) requested(id) where not exists(
      select 1 from coinops.trading_engines e where e.id=requested.id
        and e.operator_id=p_operator_id and e.environment='REAL')) then
    raise exception 'COINOPS_REPORT_COORDINATOR_SCOPE_DENIED' using errcode='42501';
  end if;
  with partitions as materialized (
    select p.row from private.read_coordinator_partition_health(p_tenant_id,v_observed_at) p(row)
  )
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'tenant_id',p_tenant_id,'product_id',p_product_id,'user_id',p_user_id,
    'operator_id',e.operator_id,'exchange_account_id',e.exchange_account_id,'trading_engine_id',e.id,
    'environment',e.environment,'symbol',e.symbol,'asset',e.base_asset,'quote_asset',e.quote_asset,'executor_shard_id',e.executor_shard_id,
    'authority_shard_id',a.shard_id,'authority_enrolled',a.trading_engine_id is not null,
    'authority_assigned_source',coalesce(a.assigned_source,'VERCEL'),'authority_pending_source',a.pending_source,
    'authority_effective_source',case when a.owner_id is not null
      then case when a.control then 'VERCEL' else a.assigned_source end end,
    'authority_generation',a.generation,'authority_state',coalesce(a.state,'LEGACY'),
    'authority_run_id',a.run_id,'authority_assigned_at',a.assigned_at,
    'authority_lease_expires_at',a.expires_at,'authority_native_acked_at',a.barrier_acked_at,
    'authority_lease_matches_run',case when a.owner_id is not null then coalesce(
      r.lease_owner=a.owner_id and r.lease_until=a.expires_at,false) end,
    'partition_state',p.row->>'state','partition_last_completed_at',p.row->>'last_completed_at',
    'partition_engine_count',p.row->'engine_count','partition_reported_engine_count',p.row->'reported_engine_count',
    'snapshot_at',v_observed_at,'evidence_basis','CURRENT_PERSISTED_COORDINATOR_METADATA'
  ) order by e.id),'[]'::jsonb) into v_result
  from coinops.trading_engines e
  left join coinops.live_coordinator_authorities a on a.trading_engine_id=e.id and a.tenant_id=p_tenant_id
  left join coinops.robot_v1_live_runs r on r.id=a.run_id and r.tenant_id=p_tenant_id and r.trading_engine_id=e.id
  left join partitions p on a.assigned_source='NODE_COORDINATOR' and p.row->>'shard_id'=e.executor_shard_id
  where e.id=any(p_engine_ids);
  return v_result;
end;
$$;

revoke all on function coinops.read_coordinator_authority_report(uuid,uuid,uuid,uuid,uuid[])
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function coinops.read_coordinator_authority_report(uuid,uuid,uuid,uuid,uuid[]) to service_role;
comment on function coinops.read_coordinator_authority_report(uuid,uuid,uuid,uuid,uuid[]) is
  'Current authority and scoped partition diagnostics only; exports no permit, hash, owner ID or runtime certification.';
notify pgrst,'reload schema';
commit;
