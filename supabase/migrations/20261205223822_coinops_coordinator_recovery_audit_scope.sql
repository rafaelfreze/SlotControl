-- CoinOps / OnPlay Platform otdfpmsegjxpqrzisfmi / coinops.
-- The restricted reconciler writes evidence inside its active lease. Only the
-- attached trigger may reconcile operator-wide incident knowledge on its behalf.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create or replace function coinops.capture_incident_knowledge() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_scope jsonb;
begin
  if tg_table_schema is distinct from 'coinops' or tg_table_name is distinct from 'watchdog_incidents' then
    raise exception 'COINOPS_WATCHDOG_RECOVERY_AUDIT_SCOPE_DENIED' using errcode='42501';
  end if;
  -- PostgREST's authenticated SET ROLE survives the definer boundary. Use the
  -- normal locked proof, never role/header claims by themselves.
  if pg_catalog.current_setting('role',true)='coinops_coordinator_writer' then
    if tg_op<>'UPDATE' then
      raise exception 'COINOPS_WATCHDOG_RECOVERY_AUDIT_SCOPE_DENIED' using errcode='42501';
    end if;
    v_scope:=private.coordinator_write_context();
    if new.shard_id is distinct from v_scope->>'shard_id'
      or new.engine_id is distinct from (v_scope->>'trading_engine_id')::uuid
      or new.account_id is distinct from (v_scope->>'exchange_account_id')::uuid
      or pg_catalog.split_part(new.incident_key,':',1) is distinct from v_scope->>'run_id'
      or old.resolved_at is not null or new.resolved_at is not null
      or new.result is distinct from 'RECOVERING' or new.state_after is distinct from 'RECOVERING'
      or pg_catalog.jsonb_typeof(new.actions_taken) is distinct from 'array'
    then raise exception 'COINOPS_WATCHDOG_RECOVERY_AUDIT_SCOPE_DENIED' using errcode='42501'; end if;
  end if;
  perform coinops.record_incident_knowledge(new.incident_id);
  return new;
end;
$$;

-- The trigger keeps its OID. No direct execute or private knowledge-table grant
-- is added for the machine writer. The existing service path is unchanged.
revoke all on function coinops.capture_incident_knowledge()
  from public,anon,authenticated,coinops_coordinator_writer,coinops_executor_fence;
commit;
