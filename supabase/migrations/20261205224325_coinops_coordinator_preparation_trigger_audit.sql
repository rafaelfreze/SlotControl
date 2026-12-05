begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

-- The restricted writer may update its current preparation, but cannot INSERT
-- audit facts. Keep that privilege private to this existing trigger instead
-- of granting a new financial write surface. Its audit payload is unchanged.
create or replace function coinops.audit_robot_v1_live_preparation()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  v_authority jsonb;
  v_run coinops.robot_v1_live_runs%rowtype;
begin
  if pg_catalog.current_setting('role',true)='coinops_coordinator_writer' then
    -- Verify the original native principal, live generation, opaque handle,
    -- lease and engine before the owner-executed INSERT. Do not trust NEW.
    v_authority:=private.coordinator_write_context();
    select * into strict v_run from coinops.robot_v1_live_runs
      where id=(v_authority->>'run_id')::uuid;
    if tg_table_schema<>'coinops' or tg_table_name<>'robot_v1_live_preparations'
      or (new.product_id,new.tenant_id,new.user_id,new.operator_id,
          new.exchange_account_id,new.trading_engine_id,new.quote_asset,new.asset)
        is distinct from
         (v_run.product_id,v_run.tenant_id,v_run.user_id,v_run.operator_id,
          v_run.exchange_account_id,v_run.trading_engine_id,v_run.quote_asset,v_run.asset) then
      raise exception 'COINOPS_COORDINATOR_PREPARATION_AUDIT_SCOPE_DENIED' using errcode='42501';
    end if;
  end if;
  insert into coinops.robot_v1_live_preparation_events
    (operator_id,exchange_account_id,trading_engine_id,quote_asset,product_id,tenant_id,user_id,asset,config_version,event_type,snapshot)
  values (new.operator_id,new.exchange_account_id,new.trading_engine_id,new.quote_asset,new.product_id,new.tenant_id,new.user_id,
    case when tg_table_name = 'robot_v1_live_preparations' then new.asset else null end,
    new.config_version,case when tg_op = 'INSERT' then 'SEEDED' else 'UPDATED' end,
    to_jsonb(new) - 'created_at' - 'updated_at');
  return new;
end;
$$;
revoke all on function coinops.audit_robot_v1_live_preparation()
  from public,anon,authenticated,coinops_coordinator_writer,coinops_executor_fence;

-- No historical row, grant on the audit table, RLS policy, lease, financial
-- parameter or caller payload is changed. Legacy service-role calls preserve
-- their existing behavior; native writes retain both BEFORE fencing and RLS.
notify pgrst,'reload schema';
commit;
