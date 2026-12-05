begin;
set local lock_timeout='3s';
set local statement_timeout='30s';
-- Avoid pairwise JSONB comparisons when attaching dictionary references.
-- This changes only the read transport, before its first web activation.
create or replace function coinops.read_live_ledger_snapshot_compact(p_run_id uuid,p_tenant_id uuid,p_engine_id uuid)
returns jsonb language sql stable security invoker set search_path='' as $$
  with owned_run as materialized (
    select r.* from coinops.robot_v1_live_runs r
    where r.id=p_run_id and r.tenant_id=p_tenant_id and r.trading_engine_id=p_engine_id
  ), first_orders as materialized (
    select o.* from coinops.robot_v1_live_orders o join owned_run r
      on o.run_id=r.id and o.tenant_id=r.tenant_id and o.trading_engine_id=r.trading_engine_id
    order by o.created_at,o.id limit 500
  ), ranked_orders as materialized (
    select o.*,dense_rank() over(order by o.config_snapshot nulls first)-1 as config_dictionary_ref
    from first_orders o
  ), configs as materialized (
    select distinct on(o.config_dictionary_ref) o.config_dictionary_ref,o.config_snapshot
    from ranked_orders o order by o.config_dictionary_ref
  )
  select pg_catalog.jsonb_build_object(
    'transport_version',2,
    'slots',coalesce((select pg_catalog.jsonb_agg(s order by s.slot_number) from (
      select s.* from coinops.robot_v1_live_slots s where s.run_id=r.id and s.tenant_id=r.tenant_id
        and s.trading_engine_id=r.trading_engine_id order by s.slot_number limit 101
    ) s),'[]'::jsonb),
    'accounts',coalesce((select pg_catalog.jsonb_agg(a order by a.slot_number) from (
      select a.* from coinops.robot_v1_live_slot_accounts a where a.product_id=r.product_id
        and a.tenant_id=r.tenant_id and a.user_id=r.user_id and a.trading_engine_id=r.trading_engine_id
      order by a.slot_number limit 101
    ) a),'[]'::jsonb),
    'orders',coalesce((select pg_catalog.jsonb_agg(
      (pg_catalog.to_jsonb(o)-'config_snapshot'-'config_dictionary_ref')
        ||pg_catalog.jsonb_build_object('config_snapshot_ref',o.config_dictionary_ref)
      order by o.created_at,o.id) from ranked_orders o),'[]'::jsonb),
    'order_configs',coalesce((select pg_catalog.jsonb_agg(c.config_snapshot order by c.config_dictionary_ref)
      from configs c),'[]'::jsonb)
  ) from owned_run r;
$$;
revoke all on function coinops.read_live_ledger_snapshot_compact(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function coinops.read_live_ledger_snapshot_compact(uuid,uuid,uuid) to service_role;
notify pgrst,'reload schema';
commit;
