begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

-- A single fresh routing proof for the exact tenant/operator/account/engine.
-- Return identities and IP only; credentials and admission remain separate.
create function coinops.read_executor_engine_binding(
  p_tenant_id uuid, p_operator_id uuid, p_account_id uuid, p_engine_id uuid
)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'operator', pg_catalog.jsonb_build_object('id', o.id, 'tenant_id', o.tenant_id, 'status', o.status),
    'account', pg_catalog.jsonb_build_object('id', a.id, 'operator_id', a.operator_id),
    'engine', pg_catalog.jsonb_build_object('id', e.id, 'operator_id', e.operator_id,
      'exchange_account_id', e.exchange_account_id, 'executor_shard_id', e.executor_shard_id),
    'shard', pg_catalog.jsonb_build_object('id', s.id, 'egress_ipv4', s.egress_ipv4)
  )
  from coinops.trading_engines e
  join coinops.operators o on o.id = e.operator_id
  join coinops.exchange_accounts a on a.id = e.exchange_account_id and a.operator_id = o.id
  join coinops.executor_shards s on s.id = e.executor_shard_id
  where e.id = p_engine_id and a.id = p_account_id and o.id = p_operator_id and o.tenant_id = p_tenant_id;
$$;

revoke all on function coinops.read_executor_engine_binding(uuid, uuid, uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function coinops.read_executor_engine_binding(uuid, uuid, uuid, uuid) to service_role;
notify pgrst, 'reload schema';
commit;
