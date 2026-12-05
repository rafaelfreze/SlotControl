-- CoinOps / OnPlay Platform otdfpmsegjxpqrzisfmi / coinops.
-- Discover only explicit Vercel assignments when the scheduled owner is Node.
-- Discovery is read-only and does not authorize any engine mutation.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create function coinops.read_live_coordinator_fallback_runs(p_tenant_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  if pg_catalog.current_setting('role',true) is distinct from 'service_role' or p_tenant_id is null then
    raise exception 'COINOPS_COORDINATOR_FALLBACK_SCOPE_DENIED' using errcode='42501';
  end if;
  return (
    with candidates as (
      select r.id as run_id,e.id as engine_id,a.shard_id,
        pg_catalog.count(*) over (partition by e.id) as active_runs
      from coinops.live_coordinator_authorities a
      join coinops.trading_engines e on e.id=a.trading_engine_id and e.executor_shard_id=a.shard_id
      join coinops.executor_shards s on s.id=a.shard_id and s.enabled
      join coinops.operators o on o.id=e.operator_id and o.tenant_id=p_tenant_id and o.status='ACTIVE'
      join coinops.robot_v1_live_runs r on r.trading_engine_id=e.id and r.tenant_id=o.tenant_id
        and r.operator_id=o.id and r.product_id=o.product_id and r.user_id=o.user_id
        and r.exchange_account_id=e.exchange_account_id
      where a.tenant_id=p_tenant_id and a.assigned_source='VERCEL' and a.state<>'DRAINING'
        and e.environment='REAL' and e.status='ACTIVE' and r.status in ('ACTIVE','PAUSED')
    )
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'run_id',run_id,'trading_engine_id',engine_id,'shard_id',shard_id) order by shard_id,engine_id),'[]'::jsonb)
    from candidates where active_runs=1
  );
end;
$$;

revoke all on function coinops.read_live_coordinator_fallback_runs(uuid)
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function coinops.read_live_coordinator_fallback_runs(uuid) to service_role;
notify pgrst,'reload schema';
commit;
