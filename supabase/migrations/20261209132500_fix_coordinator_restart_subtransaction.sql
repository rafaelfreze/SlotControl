begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

-- EXCEPTION creates a subtransaction. Its successor xmin cannot satisfy the
-- unchanged same-top-level-transaction fence when seeding child slots/events.
-- Restore the temporary legacy claim on success; SQL statement rollback restores
-- it on any error, including when a caller catches that error in its own block.
create or replace function coinops.coordinator_restart_robot_v1_live_cycle(
 p_old_run_id uuid,p_reset_key text,p_anchor_price numeric,p_gain_rate numeric,
 p_entry_spacing numeric,p_regime text,p_config_version integer,p_config_snapshot jsonb,
 p_transition_key text,p_period_key text,p_plans jsonb,p_lease_owner uuid)
returns coinops.robot_v1_live_runs language plpgsql volatile security definer set search_path='' as $$
declare v_legacy text:=pg_catalog.current_setting('request.jwt.claim.role',true);v_result coinops.robot_v1_live_runs;
begin
 if p_old_run_id is null or p_lease_owner is null then raise exception 'COINOPS_COORDINATOR_RPC_SCOPE_DENIED' using errcode='42501';end if;
 perform private.coordinator_assert_rpc_scope(p_run=>p_old_run_id,p_lease_owner=>p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role','service_role',true);
 v_result:=coinops.restart_robot_v1_live_cycle(p_old_run_id,p_reset_key,p_anchor_price,p_gain_rate,p_entry_spacing,p_regime,p_config_version,p_config_snapshot,p_transition_key,p_period_key,p_plans,p_lease_owner);
 perform pg_catalog.set_config('request.jwt.claim.role',coalesce(v_legacy,''),true);
 return v_result;
end;
$$;
revoke all on function coinops.coordinator_restart_robot_v1_live_cycle(uuid,text,numeric,numeric,numeric,text,integer,jsonb,text,text,jsonb,uuid) from public,anon,authenticated,service_role,coinops_executor_fence;
grant execute on function coinops.coordinator_restart_robot_v1_live_cycle(uuid,text,numeric,numeric,numeric,text,integer,jsonb,text,text,jsonb,uuid) to coinops_coordinator_writer;
commit;