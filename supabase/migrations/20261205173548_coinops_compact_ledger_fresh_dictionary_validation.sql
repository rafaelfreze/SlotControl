begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

-- One fresh MVCC snapshot and the same scope/page boundaries as v3. Only the
-- ordered dictionary can be conditionally omitted; orders, slots and accounts
-- are always rebuilt from the current snapshot. No persisted cache.
create function coinops.read_live_ledger_snapshot_compact_v4(
  p_run_id uuid, p_tenant_id uuid, p_engine_id uuid, p_known_dictionary_sha256 text default null
) returns jsonb language sql stable security invoker set search_path = '' as $$
  with owned_run as materialized (
    select r.* from coinops.robot_v1_live_runs r
    where r.id=p_run_id and r.tenant_id=p_tenant_id and r.trading_engine_id=p_engine_id
  ), first_orders as materialized (
    select o as row_data,o.id,o.created_at,o.config_snapshot,o.config_snapshot::text collate "C" as config_key
    from coinops.robot_v1_live_orders o join owned_run r
      on o.run_id=r.id and o.tenant_id=r.tenant_id and o.trading_engine_id=r.trading_engine_id
    order by o.created_at,o.id limit 500
  ), ranked_orders as materialized (
    -- Compare complete canonical JSON representations exactly. JSONB numeric
    -- equality alone folds differing scales, and SQL NULL is not JSON null.
    select o.*,dense_rank() over(order by o.config_key nulls first)-1 as config_dictionary_ref
    from first_orders o
  ), configs as materialized (
    select distinct on(o.config_dictionary_ref) o.config_dictionary_ref as ref,o.config_snapshot,o.config_key
    from ranked_orders o order by o.config_dictionary_ref
  ), fingerprint as materialized (
    -- Length framing keeps the full UTF-8 JSON config and its boundaries.
    -- A distinct -1 sentinel binds SQL NULL without conflating JSON null.
    select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      'coinops-live-ledger-dictionary-v4:'||p_run_id::text||':'||p_tenant_id::text||':'||p_engine_id::text||':'||
      coalesce(pg_catalog.string_agg(coalesce(pg_catalog.octet_length(config_key)::text||':'||config_key,'-1:'),'' order by ref),''),
      'UTF8')),'hex') as sha256
    from configs
  ), proof as materialized (
    select sha256,coalesce(sha256=p_known_dictionary_sha256 collate "C",false) as unchanged from fingerprint
  ), configs_to_pack as materialized (
    select c.ref,c.config_snapshot from configs c cross join proof p where not p.unchanged
  ), source_items as materialized (
    select c.ref,item.key,item.value,count(*) over(partition by c.ref) as item_count
    from configs_to_pack c cross join lateral (
      select x.key,x.value
      from pg_catalog.jsonb_each(case when pg_catalog.jsonb_typeof(c.config_snapshot->'entry_price_sources')='object'
        then c.config_snapshot->'entry_price_sources' else '{}'::jsonb end) x
      limit 101
    ) item
  ), ranked_sources as materialized (
    select ref,key,value,dense_rank() over(order by key collate "C",value::text collate "C")-1 as item_ref
    from source_items where item_count<=100
  ), source_dictionary as materialized (
    select distinct on(item_ref) item_ref,key,value from ranked_sources order by item_ref
  ), source_refs as (
    select ref,pg_catalog.jsonb_agg(item_ref order by key collate "C") as refs
    from ranked_sources group by ref
  ), assignment_shapes as materialized (
    select ref,case when pg_catalog.jsonb_typeof(config_snapshot#>'{entry_priority_checkpoint,assignments}')='array'
      then config_snapshot#>'{entry_priority_checkpoint,assignments}' end as items
    from configs_to_pack
  ), ranked_assignments as materialized (
    select s.ref,x.position,x.value,dense_rank() over(order by x.value::text collate "C")-1 as item_ref
    from assignment_shapes s cross join lateral pg_catalog.jsonb_array_elements(
      case when pg_catalog.jsonb_array_length(s.items)<=100 then s.items else '[]'::jsonb end
    ) with ordinality x(value,position)
  ), assignment_dictionary as materialized (
    select distinct on(item_ref) item_ref,value from ranked_assignments order by item_ref
  ), assignment_refs as (
    select ref,pg_catalog.jsonb_agg(item_ref order by position) as refs
    from ranked_assignments group by ref
  ), packing as (
    -- Leave one-off/sparse values inline rather than adding a dictionary that
    -- mostly repeats the same body. The threshold changes encoding only.
    select (select count(*) from ranked_sources)>=greatest(2,2*(select count(*) from source_dictionary)) as use_sources,
      (select count(*) from ranked_assignments)>=greatest(2,2*(select count(*) from assignment_dictionary)) as use_assignments
  ), parts as (
    select c.ref,c.config_snapshot,
      case when p.use_sources and pg_catalog.jsonb_typeof(c.config_snapshot->'entry_price_sources')='object'
        and not exists(select 1 from source_items x where x.ref=c.ref and x.item_count>100)
        then coalesce(s.refs,'[]'::jsonb) end as sources,
      case when p.use_assignments and pg_catalog.jsonb_array_length(a.items)<=100
        then coalesce(ar.refs,'[]'::jsonb) end as assignments
    from configs_to_pack c cross join packing p
    join assignment_shapes a using(ref)
    left join source_refs s using(ref)
    left join assignment_refs ar using(ref)
  ), stripped as (
    select ref,sources,assignments,
      case when sources is not null then config_snapshot-'entry_price_sources'
        else config_snapshot end as body
    from parts
  )
  select pg_catalog.jsonb_build_object(
    'transport_version',4,
    'dictionary_scope',pg_catalog.jsonb_build_object('run_id',r.id,'tenant_id',r.tenant_id,'trading_engine_id',r.trading_engine_id),
    'dictionary_sha256',p.sha256,
    'dictionary_unchanged',p.unchanged,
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
      (pg_catalog.to_jsonb(pg_catalog.jsonb_populate_record(o.row_data,'{"config_snapshot":null}'::jsonb))-'config_snapshot')
        ||pg_catalog.jsonb_build_object('config_snapshot_ref',o.config_dictionary_ref)
      order by o.created_at,o.id) from ranked_orders o),'[]'::jsonb)
  )||case when p.unchanged then '{}'::jsonb else pg_catalog.jsonb_build_object(
    'order_configs',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
      case when assignments is not null then body#-'{entry_priority_checkpoint,assignments}' else body end,
      sources,assignments) order by ref) from stripped),'[]'::jsonb),
    'price_sources',case when (select use_sources from packing) then coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(key,value) order by item_ref) from source_dictionary
    ),'[]'::jsonb) else '[]'::jsonb end,
    'priority_assignments',case when (select use_assignments from packing) then coalesce((
      select pg_catalog.jsonb_agg(value order by item_ref) from assignment_dictionary
    ),'[]'::jsonb) else '[]'::jsonb end
  ) end from owned_run r cross join proof p;
$$;
revoke all on function coinops.read_live_ledger_snapshot_compact_v4(uuid,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function coinops.read_live_ledger_snapshot_compact_v4(uuid,uuid,uuid,text) to service_role;
notify pgrst,'reload schema';
commit;
