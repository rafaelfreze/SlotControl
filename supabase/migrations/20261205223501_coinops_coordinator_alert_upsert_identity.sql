begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

-- PostgREST ON CONFLICT DO UPDATE sets every column supplied in the JSON
-- object, including the unchanged identity needed for a possible INSERT.
-- Permit only those exact repeated columns, and enforce OLD=NEW independently
-- before any writer UPDATE. RLS still requires the active native principal,
-- own engine, current lease, generation and opaque handle for INSERT/UPDATE.
create function private.coordinator_alert_identity_immutable()
returns trigger language plpgsql set search_path='' as $$
begin
  if pg_catalog.current_setting('role',true)='coinops_coordinator_writer'
    and (new.id,new.product_id,new.tenant_id,new.user_id,new.asset,new.alert_key,
      new.operator_id,new.exchange_account_id,new.trading_engine_id,new.quote_asset)
    is distinct from
    (old.id,old.product_id,old.tenant_id,old.user_id,old.asset,old.alert_key,
      old.operator_id,old.exchange_account_id,old.trading_engine_id,old.quote_asset) then
    raise exception 'COINOPS_COORDINATOR_ALERT_IDENTITY_IMMUTABLE' using errcode='42501';
  end if;
  return new;
end;
$$;
revoke all on function private.coordinator_alert_identity_immutable()
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
create trigger aa_coordinator_alert_identity_immutable
  before update on coinops.robot_v1_live_alerts for each row
  execute function private.coordinator_alert_identity_immutable();

grant update(product_id,tenant_id,user_id,asset,alert_key,operator_id,
  exchange_account_id,trading_engine_id,quote_asset)
  on coinops.robot_v1_live_alerts to coinops_coordinator_writer;

-- first_seen_at and all existing mutable columns retain their current grants.
-- No row rewrite, age reset, table-wide grant, private USAGE, DELETE, bypass,
-- public API/RPC, change to financial guards, or notification retry is added.
notify pgrst,'reload schema';
commit;
