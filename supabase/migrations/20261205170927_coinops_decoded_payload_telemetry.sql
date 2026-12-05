-- CoinOps / otdfpmsegjxpqrzisfmi / coinops. Invocation-local diagnostics only.
-- Decoded consumed payload is NOT compressed/network/billable egress.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';
alter table coinops.operational_job_audits add column data_io jsonb;
comment on column coinops.operational_job_audits.data_io is
 'Optional invocation-local decoded_payload_bytes v1, fixed categories/counters only; NULL is historical/unobserved, not zero billable egress.';

create or replace function coinops.record_operational_job_audit(p_tenant_id uuid,p_observation jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare
 v_now timestamptz:=clock_timestamp();v_day date:=(v_now at time zone 'UTC')::date;
 v_row coinops.operational_job_audits%rowtype;v_previous coinops.operational_job_audits%rowtype;
 v_item record;v_code text;v_category record;v_metric record;
 v_inserted boolean:=false;v_cleanup boolean:=false;
begin
 if p_tenant_id is null or jsonb_typeof(p_observation) is distinct from 'object'
  or octet_length(p_observation::text)>8192
  or not exists(select 1 from coinops.operators where tenant_id=p_tenant_id)
  or exists(select 1 from jsonb_object_keys(p_observation)k where k not in
   ('invocation_id','job_name','release_sha','started_at','duration_ms','rss_bytes','http_status','outcome','engine_count','report_counts','error_codes','data_io'))
 then raise exception 'COINOPS_JOB_AUDIT_SCOPE_OR_PAYLOAD_INVALID';end if;
 v_row.tenant_id:=p_tenant_id;v_row.invocation_id:=(p_observation->>'invocation_id')::uuid;
 v_row.job_name:=p_observation->>'job_name';v_row.release_sha:=p_observation->>'release_sha';
 v_row.started_at:=(p_observation->>'started_at')::timestamptz;
 v_row.duration_ms:=(p_observation->>'duration_ms')::integer;v_row.rss_bytes:=(p_observation->>'rss_bytes')::bigint;
 v_row.http_status:=(p_observation->>'http_status')::integer;v_row.outcome:=p_observation->>'outcome';
 v_row.engine_count:=(p_observation->>'engine_count')::integer;v_row.report_counts:=p_observation->'report_counts';
 v_row.data_io:=nullif(p_observation->'data_io','null'::jsonb);
 if jsonb_typeof(p_observation->'error_codes') is distinct from 'array'
  or jsonb_typeof(v_row.report_counts) is distinct from 'object' or v_row.started_at is null or not isfinite(v_row.started_at)
  or v_row.started_at<v_now-interval '1 day' or v_row.started_at>v_now+interval '1 minute'
 then raise exception 'COINOPS_JOB_AUDIT_PAYLOAD_INVALID';end if;
 select coalesce(array_agg(code order by code),'{}'::text[])into v_row.error_codes
  from(select distinct jsonb_array_elements_text(p_observation->'error_codes')code)c;
 foreach v_code in array v_row.error_codes loop
  if v_code is null or v_code!~'^(COINOPS|WATCHDOG|EXECUTOR)_[A-Z0-9_]{1,100}$'
  then raise exception 'COINOPS_JOB_AUDIT_CODE_INVALID';end if;
 end loop;
 for v_item in select key,value from jsonb_each(v_row.report_counts)loop
  if v_item.key not in('OK','PASS','FAILED','CRITICAL','RECOVERED','RESTARTED','RETRY','BUSY_OR_INACTIVE',
   'LEASE_BUSY','INACTIVE','ACTIVE','PAUSED','BLOCKED_SAFE','RECOVERING','HEALTHY','DEGRADED','STALE','OFFLINE','UNKNOWN')
   or jsonb_typeof(v_item.value)<>'number' or v_item.value::text!~'^[0-9]{1,6}$'
  then raise exception 'COINOPS_JOB_AUDIT_COUNTS_INVALID';end if;
 end loop;
 if v_row.data_io is not null then
  if jsonb_typeof(v_row.data_io) is distinct from 'object' or octet_length(v_row.data_io::text)>4096
   or v_row.data_io->'version' is distinct from '1'::jsonb
   or v_row.data_io->>'metric' is distinct from 'decoded_payload_bytes'
   or jsonb_typeof(v_row.data_io->'saturated') is distinct from 'boolean'
   or jsonb_typeof(v_row.data_io->'categories') is distinct from 'object'
   or exists(select 1 from jsonb_object_keys(v_row.data_io)k where k not in('version','metric','saturated','categories'))
  then raise exception 'COINOPS_JOB_DATA_IO_INVALID';end if;
  for v_category in select key,value from jsonb_each(v_row.data_io->'categories')loop
   if v_category.key not in('LEDGER','ROUTING','CAPITAL','STRATEGY','WATCHDOG','CAPACITY','OBSERVABILITY','OTHER_COINOPS')
    or jsonb_typeof(v_category.value) is distinct from 'object'
   then raise exception 'COINOPS_JOB_DATA_IO_INVALID';end if;
   if (select count(*)from jsonb_object_keys(v_category.value))<>9
   then raise exception 'COINOPS_JOB_DATA_IO_INVALID';end if;
   for v_metric in select key,value from jsonb_each(v_category.value)loop
    if v_metric.key not in('requests','responses','request_errors','decoded_payload_bytes','completed','cancelled','body_errors','unmeasured','open_responses')
      or jsonb_typeof(v_metric.value) is distinct from 'number' or v_metric.value::text!~'^[0-9]{1,16}$'
    then raise exception 'COINOPS_JOB_DATA_IO_INVALID';end if;
    if v_metric.value::text::numeric>(case when v_metric.key='decoded_payload_bytes'then 9007199254740991 else 1000000000 end)
    then raise exception 'COINOPS_JOB_DATA_IO_INVALID';end if;
   end loop;
   if not(v_row.data_io->>'saturated')::boolean and (
     (v_category.value->>'responses')::numeric+(v_category.value->>'request_errors')::numeric>(v_category.value->>'requests')::numeric
     or (v_category.value->>'completed')::numeric+(v_category.value->>'cancelled')::numeric
      +(v_category.value->>'body_errors')::numeric+(v_category.value->>'unmeasured')::numeric
      +(v_category.value->>'open_responses')::numeric<>(v_category.value->>'responses')::numeric)
   then raise exception 'COINOPS_JOB_DATA_IO_INCONSISTENT';end if;
  end loop;
 end if;
 insert into coinops.operational_job_audits(tenant_id,invocation_id,job_name,release_sha,started_at,duration_ms,
  rss_bytes,http_status,outcome,engine_count,report_counts,error_codes,data_io)
 values(v_row.tenant_id,v_row.invocation_id,v_row.job_name,v_row.release_sha,v_row.started_at,v_row.duration_ms,
  v_row.rss_bytes,v_row.http_status,v_row.outcome,v_row.engine_count,v_row.report_counts,v_row.error_codes,v_row.data_io)
 on conflict(tenant_id,invocation_id)do nothing returning true into v_inserted;
 if not coalesce(v_inserted,false)then
  select * into v_previous from coinops.operational_job_audits where tenant_id=p_tenant_id and invocation_id=v_row.invocation_id;
  if(to_jsonb(v_previous)-'recorded_at')is distinct from(to_jsonb(v_row)-'recorded_at')
  then raise exception 'COINOPS_JOB_AUDIT_REPLAY_MISMATCH';end if;
 end if;
 insert into coinops.operational_job_audit_maintenance(tenant_id,last_cleanup_day)values(p_tenant_id,v_day)
 on conflict(tenant_id)do update set last_cleanup_day=excluded.last_cleanup_day
 where coinops.operational_job_audit_maintenance.last_cleanup_day<excluded.last_cleanup_day returning true into v_cleanup;
 if coalesce(v_cleanup,false)then
  delete from coinops.operational_job_audits a where(a.tenant_id,a.invocation_id)in
   (select tenant_id,invocation_id from coinops.operational_job_audits where tenant_id=p_tenant_id
    and recorded_at<v_now-interval '30 days' order by recorded_at,invocation_id limit 10000);
 end if;
 return coalesce(v_inserted,false);
end $$;
revoke all on function coinops.record_operational_job_audit(uuid,jsonb)from public,anon,authenticated;
grant execute on function coinops.record_operational_job_audit(uuid,jsonb)to service_role;
commit;
