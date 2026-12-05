begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

-- Consolidate three existing reads into one MVCC snapshot. Keep the ledger
-- read-only and bound the first order page exactly like the REST reader.
create function coinops.read_live_ledger_snapshot(p_run_id uuid, p_tenant_id uuid, p_engine_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'slots', coalesce((
      select pg_catalog.jsonb_agg(s order by s.slot_number)
      from (
        select s.* from coinops.robot_v1_live_slots s
        where s.run_id = r.id and s.tenant_id = r.tenant_id and s.trading_engine_id = r.trading_engine_id
        order by s.slot_number limit 101
      ) s
    ), '[]'::jsonb),
    'accounts', coalesce((
      select pg_catalog.jsonb_agg(a order by a.slot_number)
      from (
        select a.* from coinops.robot_v1_live_slot_accounts a
        where a.product_id = r.product_id and a.tenant_id = r.tenant_id and a.user_id = r.user_id
          and a.trading_engine_id = r.trading_engine_id
        order by a.slot_number limit 101
      ) a
    ), '[]'::jsonb),
    'orders', coalesce((
      select pg_catalog.jsonb_agg(o order by o.created_at, o.id)
      from (
        select o.* from coinops.robot_v1_live_orders o
        where o.run_id = r.id and o.tenant_id = r.tenant_id and o.trading_engine_id = r.trading_engine_id
        order by o.created_at, o.id limit 500
      ) o
    ), '[]'::jsonb)
  )
  from coinops.robot_v1_live_runs r
  where r.id = p_run_id and r.tenant_id = p_tenant_id and r.trading_engine_id = p_engine_id;
$$;

revoke all on function coinops.read_live_ledger_snapshot(uuid, uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function coinops.read_live_ledger_snapshot(uuid, uuid, uuid) to service_role;
notify pgrst, 'reload schema';
commit;
