-- Admission policy only. Existing engines, orders and reservations are untouched.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$
begin
  if coinops.executor_capacity_policy()->>'version' is distinct from 'capacity-v3-20260930' then
    raise exception 'COINOPS_ADMISSION_POLICY_PREDECESSOR_MISMATCH';
  end if;
end $$;

create or replace function coinops.executor_capacity_policy()
returns jsonb language sql immutable security invoker set search_path = '' as $$
  select '{"version":"capacity-v4-20261204","binance_limit":6000,"incremental_weight":900,"incremental_source":"CONSERVATIVE_UNCALIBRATED","observe_ratio":0.50,"warning_ratio":0.65,"capacity_ratio":0.75,"admission_ratio":0.70,"recovery_ratio":0.30,"telemetry_max_age_seconds":120,"cpu_max_percent":70,"ram_max_percent":75,"reconciliation_max_ms":120000,"pressure_window_minutes":15,"minimum_weight_samples":15,"reopen_ratio":0.70,"reopen_healthy_seconds":0,"hard_current_ratio":0.75,"hard_projected_ratio":0.90,"peak_hold_minutes":15}'::jsonb
$$;

alter table coinops.executor_shards alter column admission_ratio set default 0.70;
update coinops.executor_shards set admission_ratio = 0.70 where admission_ratio <> 0.70;

-- Carry only matching runtime/config attestations. Keep their original proof
-- and timestamp, and leave exact-slot workload proofs bound to their own policy.
update coinops.executor_admission_attestations a
set policy_version = 'capacity-v4-20261204',
    evidence = a.evidence || jsonb_build_object('capacity_policy_review', '20261204132000_coinops_admission_projection_70')
from coinops.executor_admission_release r, coinops.executor_shards s
where r.singleton and s.enabled and a.shard_id = s.id
  and a.policy_version = 'capacity-v3-20260930' and r.policy_version = a.policy_version
  and a.target_sha = r.target_sha and a.runtime_sha256 = r.runtime_sha256 and a.node_version = r.node_version
  and a.egress_ipv4 = s.egress_ipv4 and a.evidence->>'config_status' = 'PASS'
  and s.binance_limit_per_min = 6000 and s.incremental_engine_weight = 900;

update coinops.executor_admission_release
set policy_version = 'capacity-v4-20261204'
where singleton and policy_version = 'capacity-v3-20260930';

-- The collector writes decisions under the new revision on its next fresh
-- sample. No replay, fabricated warm-up evidence or direct reset of decisions.
commit;
