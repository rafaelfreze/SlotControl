-- Product CoinOps / otdfpmsegjxpqrzisfmi / schema coinops.
-- Compact service-only job outcomes. Never reads or mutates trading state.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

create table coinops.operational_job_audits (
 tenant_id uuid not null,
 invocation_id uuid not null,
 job_name text not null check(job_name in ('live-execution','live-monitor','coinops-watchdog','coinops-capacity','coinops-push')),
 release_sha text check(release_sha ~ '^[a-f0-9]{40}$'),
 started_at timestamptz not null,
 recorded_at timestamptz not null default clock_timestamp(),
 duration_ms integer not null check(duration_ms between 0 and 900000),
 rss_bytes bigint not null check(rss_bytes between 0 and 68719476736),
 http_status integer not null check(http_status between 100 and 599),
 outcome text not null check(outcome in ('SUCCEEDED','FAILED','DEGRADED','DISABLED')),
 engine_count integer check(engine_count between 0 and 10000),
 report_counts jsonb not null check(jsonb_typeof(report_counts)='object' and octet_length(report_counts::text)<=4096),
 error_codes text[] not null check(cardinality(error_codes)<=16),
 primary key(tenant_id,invocation_id)
);
create index operational_job_audits_timeline on coinops.operational_job_audits(tenant_id,recorded_at,invocation_id);
create index operational_job_audits_job_time on coinops.operational_job_audits(tenant_id,job_name,started_at desc);
create table coinops.operational_job_audit_maintenance (
 tenant_id uuid primary key,
 last_cleanup_day date not null
);
alter table coinops.operational_job_audits enable row level security;
alter table coinops.operational_job_audits force row level security;
alter table coinops.operational_job_audit_maintenance enable row level security;
alter table coinops.operational_job_audit_maintenance force row level security;
revoke all on coinops.operational_job_audits,coinops.operational_job_audit_maintenance from public,anon,authenticated,service_role;
grant select on coinops.operational_job_audits,coinops.operational_job_audit_maintenance to service_role;

-- Definer is necessary only for immutable insert + bounded internal retention;
-- service_role has no direct INSERT/UPDATE/DELETE and clients have no privileges.
create function coinops.record_operational_job_audit(p_tenant_id uuid,p_observation jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare
 v_now timestamptz:=clock_timestamp(); v_day date:=(v_now at time zone 'UTC')::date;
 v_row coinops.operational_job_audits%rowtype; v_previous coinops.operational_job_audits%rowtype;
 v_item record; v_code text; v_inserted boolean:=false; v_cleanup boolean:=false;
begin
 if p_tenant_id is null or jsonb_typeof(p_observation) is distinct from 'object'
  or octet_length(p_observation::text)>8192
  or not exists(select 1 from coinops.operators where tenant_id=p_tenant_id)
  or exists(select 1 from jsonb_object_keys(p_observation) k where k not in
   ('invocation_id','job_name','release_sha','started_at','duration_ms','rss_bytes','http_status','outcome','engine_count','report_counts','error_codes'))
 then raise exception 'COINOPS_JOB_AUDIT_SCOPE_OR_PAYLOAD_INVALID'; end if;
 v_row.tenant_id:=p_tenant_id;
 v_row.invocation_id:=(p_observation->>'invocation_id')::uuid;
 v_row.job_name:=p_observation->>'job_name';
 v_row.release_sha:=p_observation->>'release_sha';
 v_row.started_at:=(p_observation->>'started_at')::timestamptz;
 v_row.duration_ms:=(p_observation->>'duration_ms')::integer;
 v_row.rss_bytes:=(p_observation->>'rss_bytes')::bigint;
 v_row.http_status:=(p_observation->>'http_status')::integer;
 v_row.outcome:=p_observation->>'outcome';
 v_row.engine_count:=(p_observation->>'engine_count')::integer;
 v_row.report_counts:=p_observation->'report_counts';
 if jsonb_typeof(p_observation->'error_codes') is distinct from 'array'
   or jsonb_typeof(v_row.report_counts) is distinct from 'object'
   or v_row.started_at is null or not isfinite(v_row.started_at)
   or v_row.started_at<v_now-interval '1 day' or v_row.started_at>v_now+interval '1 minute'
 then raise exception 'COINOPS_JOB_AUDIT_PAYLOAD_INVALID'; end if;
 select coalesce(array_agg(code order by code),'{}'::text[]) into v_row.error_codes
  from(select distinct jsonb_array_elements_text(p_observation->'error_codes') code) c;
 foreach v_code in array v_row.error_codes loop
  if v_code is null or v_code !~ '^(COINOPS|WATCHDOG|EXECUTOR)_[A-Z0-9_]{1,100}$'
  then raise exception 'COINOPS_JOB_AUDIT_CODE_INVALID'; end if;
 end loop;
 for v_item in select key,value from jsonb_each(v_row.report_counts) loop
  if v_item.key not in ('OK','PASS','FAILED','CRITICAL','RECOVERED','RESTARTED','RETRY','BUSY_OR_INACTIVE',
    'LEASE_BUSY','INACTIVE','ACTIVE','PAUSED','BLOCKED_SAFE','RECOVERING','HEALTHY','DEGRADED','STALE','OFFLINE','UNKNOWN')
    or jsonb_typeof(v_item.value)<>'number' or v_item.value::text !~ '^[0-9]{1,6}$'
  then raise exception 'COINOPS_JOB_AUDIT_COUNTS_INVALID'; end if;
 end loop;
 insert into coinops.operational_job_audits(tenant_id,invocation_id,job_name,release_sha,started_at,
   duration_ms,rss_bytes,http_status,outcome,engine_count,report_counts,error_codes)
 values(v_row.tenant_id,v_row.invocation_id,v_row.job_name,v_row.release_sha,v_row.started_at,
   v_row.duration_ms,v_row.rss_bytes,v_row.http_status,v_row.outcome,v_row.engine_count,v_row.report_counts,v_row.error_codes)
 on conflict(tenant_id,invocation_id)do nothing returning true into v_inserted;
 if not coalesce(v_inserted,false) then
  select * into v_previous from coinops.operational_job_audits
   where tenant_id=p_tenant_id and invocation_id=v_row.invocation_id;
  if (to_jsonb(v_previous)-'recorded_at') is distinct from (to_jsonb(v_row)-'recorded_at')
  then raise exception 'COINOPS_JOB_AUDIT_REPLAY_MISMATCH'; end if;
 end if;
 -- One winner per tenant/UTC day. At most 10k expired diagnostic rows removed;
 -- no cron, no financial tables, no history rewrite, no unbounded scan/delete.
 insert into coinops.operational_job_audit_maintenance(tenant_id,last_cleanup_day) values(p_tenant_id,v_day)
 on conflict(tenant_id)do update set last_cleanup_day=excluded.last_cleanup_day
 where coinops.operational_job_audit_maintenance.last_cleanup_day<excluded.last_cleanup_day
 returning true into v_cleanup;
 if coalesce(v_cleanup,false) then
  delete from coinops.operational_job_audits a where(a.tenant_id,a.invocation_id)in
   (select tenant_id,invocation_id from coinops.operational_job_audits where tenant_id=p_tenant_id
    and recorded_at<v_now-interval '30 days' order by recorded_at,invocation_id limit 10000);
 end if;
 return coalesce(v_inserted,false);
end $$;
revoke all on function coinops.record_operational_job_audit(uuid,jsonb) from public,anon,authenticated;
grant execute on function coinops.record_operational_job_audit(uuid,jsonb) to service_role;
comment on table coinops.operational_job_audits is 'Sanitized cron outcome diagnostics; 30-day minimum retention, bounded daily expiry; not a financial ledger, trace store or runtime peak measurement.';
commit;
