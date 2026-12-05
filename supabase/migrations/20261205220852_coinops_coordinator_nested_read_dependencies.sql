begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

-- trading_engines.order_owner_prefix is generated STORED. PostgreSQL checks
-- EXECUTE when recomputing it during an otherwise permitted, fenced UPDATE.
-- This immutable/strict function hashes only its arguments; it reads no state.
-- No private schema USAGE, table access, identity mutation or role is granted.
grant execute on function private.coinops_order_owner_prefix(uuid,uuid,boolean,text)
  to coinops_coordinator_writer;

-- The canonical totals view is security_invoker=true. Wrapping that view in
-- another view does NOT turn its base-table ACL into owner execution. Enter a
-- real SECDEF statement, validate the original native principal/session, and
-- return only the existing19 columns for the validated tenant/REAL. The source
-- aggregation remains canonical; no copy of monthly/lifetime finance logic.
create function private.coordinator_read_slot_gain_totals()
returns table(
  product_id uuid,tenant_id uuid,user_id uuid,environment text,asset text,
  slot_number integer,physical_slot_id text,lifetime_gain_count integer,
  monthly_gain_count integer,period_key text,timezone text,market_gain_count integer,
  manual_gain_count integer,monthly_market_gain_count integer,monthly_manual_gain_count integer,
  operator_id uuid,exchange_account_id uuid,trading_engine_id uuid,quote_asset text
) language sql stable security definer set search_path='' as $$
  select g.product_id,g.tenant_id,g.user_id,g.environment,g.asset,g.slot_number,g.physical_slot_id,
    g.lifetime_gain_count,g.monthly_gain_count,g.period_key,g.timezone,g.market_gain_count,
    g.manual_gain_count,g.monthly_market_gain_count,g.monthly_manual_gain_count,
    g.operator_id,g.exchange_account_id,g.trading_engine_id,g.quote_asset
  from coinops.robot_v1_slot_gain_totals g
  where g.tenant_id=((select private.coordinator_request_principal())->>'tenant_id')::uuid
    and g.environment='REAL';
$$;
revoke all on function private.coordinator_read_slot_gain_totals()
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function private.coordinator_read_slot_gain_totals() to coinops_coordinator_writer;

create or replace view coinops.coordinator_slot_gain_totals with(security_barrier=true) as
  select g.product_id,g.tenant_id,g.user_id,g.environment,g.asset,g.slot_number,g.physical_slot_id,
    g.lifetime_gain_count,g.monthly_gain_count,g.period_key,g.timezone,g.market_gain_count,
    g.manual_gain_count,g.monthly_market_gain_count,g.monthly_manual_gain_count,
    g.operator_id,g.exchange_account_id,g.trading_engine_id,g.quote_asset
  from private.coordinator_read_slot_gain_totals() g;

-- Existing view grants are preserved. No SELECT on the immutable facts table,
-- no write grant, no modification to claims, RLS, fences, generations or rows.
notify pgrst,'reload schema';
commit;
