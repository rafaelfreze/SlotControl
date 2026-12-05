-- CoinOps / otdfpmsegjxpqrzisfmi / coinops. Coordinator diagnostics only.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

-- Grace starts on the assignment transition, never on a lease renewal.
alter table coinops.live_coordinator_authorities
  add column assigned_at timestamptz not null default pg_catalog.clock_timestamp();

create function private.stamp_coordinator_assignment()
returns trigger language plpgsql set search_path='' as $$
begin
  new.assigned_at:=case when new.assigned_source is distinct from old.assigned_source
    then pg_catalog.clock_timestamp() else old.assigned_at end;
  return new;
end;
$$;
create trigger stamp_coordinator_assignment before update of assigned_source,assigned_at
  on coinops.live_coordinator_authorities for each row execute function private.stamp_coordinator_assignment();

create table coinops.coordinator_partition_checks(
  tenant_id uuid not null,
  shard_id text not null references coinops.executor_shards(id) on delete restrict,
  invocation_id uuid not null,
  release_sha text not null check(release_sha~'^[0-9a-f]{40}$'),
  started_at timestamptz not null,
  finished_at timestamptz not null check(finished_at>=started_at),
  recorded_at timestamptz not null default pg_catalog.clock_timestamp(),
  duration_ms integer not null check(duration_ms between 0 and 900000),
  timeout_ms integer not null check(timeout_ms between 10000 and 600000),
  outcome text not null check(outcome in ('SUCCEEDED','FAILED')),
  engine_count integer check(engine_count between 0 and 10000),
  rss_bytes bigint check(rss_bytes between 0 and 68719476736),
  report_counts jsonb not null default '{}'::jsonb,
  error_codes text[] not null default '{}'::text[],
  data_io jsonb,
  primary key(tenant_id,shard_id,invocation_id),
  check(outcome='FAILED' or engine_count is not null)
);
create index coordinator_partition_checks_completed
  on coinops.coordinator_partition_checks(tenant_id,shard_id,finished_at desc,invocation_id desc);
alter table coinops.coordinator_partition_checks enable row level security;
alter table coinops.coordinator_partition_checks force row level security;
revoke all on coinops.coordinator_partition_checks
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant select on coinops.coordinator_partition_checks to service_role;

-- Assignment and canonical active run define coverage, not the set of
-- reporters. In particular a disabled expected shard must still go stale.
create function private.expected_coordinator_partitions(p_tenant_id uuid)
returns table(shard_id text,engine_count integer,expected_since timestamptz)
language sql stable set search_path='' as $$
  select a.shard_id,count(*)::integer,min(a.assigned_at)
  from coinops.live_coordinator_authorities a
  join coinops.trading_engines e on e.id=a.trading_engine_id and e.executor_shard_id=a.shard_id
  where a.tenant_id=p_tenant_id and a.assigned_source='NODE_COORDINATOR'
    and e.environment='REAL' and e.status='ACTIVE'
    and exists(select 1 from coinops.robot_v1_live_runs r
      where r.trading_engine_id=e.id and r.tenant_id=p_tenant_id and r.status in ('ACTIVE','PAUSED'))
  group by a.shard_id;
$$;

-- Same bounded diagnostics vocabulary as the operational job audit, with
-- the coordinator's own typed codes. No nested arbitrary payloads are retained.
create function private.assert_coordinator_partition_data_io(p_data jsonb)
returns void language plpgsql immutable set search_path='' as $$
declare v_category record;
begin
  if p_data is null then return;end if;
  if pg_catalog.jsonb_typeof(p_data) is distinct from 'object' or pg_catalog.octet_length(p_data::text)>4096
    or p_data->'version' is distinct from '1'::jsonb or p_data->>'metric' is distinct from 'decoded_payload_bytes'
    or pg_catalog.jsonb_typeof(p_data->'saturated') is distinct from 'boolean'
    or pg_catalog.jsonb_typeof(p_data->'categories') is distinct from 'object'
    or exists(select 1 from pg_catalog.jsonb_object_keys(p_data)k
      where k not in ('version','metric','saturated','categories')) then
    raise exception 'COINOPS_COORDINATOR_PARTITION_DATA_IO_INVALID';
  end if;
  for v_category in select key,value from pg_catalog.jsonb_each(p_data->'categories') loop
    if v_category.key not in ('LEDGER','ROUTING','CAPITAL','STRATEGY','WATCHDOG','CAPACITY','OBSERVABILITY','OTHER_COINOPS')
      or pg_catalog.jsonb_typeof(v_category.value) is distinct from 'object' then
      raise exception 'COINOPS_COORDINATOR_PARTITION_DATA_IO_INVALID';
    end if;
    if (select count(*) from pg_catalog.jsonb_object_keys(v_category.value))<>9
      or exists(select 1 from pg_catalog.jsonb_each(v_category.value)m
        where m.key not in ('requests','responses','request_errors','decoded_payload_bytes','completed','cancelled',
          'body_errors','unmeasured','open_responses')
          or pg_catalog.jsonb_typeof(m.value) is distinct from 'number' or m.value::text!~'^[0-9]{1,16}$') then
      raise exception 'COINOPS_COORDINATOR_PARTITION_DATA_IO_INVALID';
    end if;
    if exists(select 1 from pg_catalog.jsonb_each(v_category.value)m where m.value::text::numeric>
      (case when m.key='decoded_payload_bytes' then 9007199254740991 else 1000000000 end)) then
      raise exception 'COINOPS_COORDINATOR_PARTITION_DATA_IO_INVALID';
    end if;
    if not (p_data->>'saturated')::boolean and (
      (v_category.value->>'responses')::numeric+(v_category.value->>'request_errors')::numeric>(v_category.value->>'requests')::numeric
      or (v_category.value->>'completed')::numeric+(v_category.value->>'cancelled')::numeric
      +(v_category.value->>'body_errors')::numeric+(v_category.value->>'unmeasured')::numeric
      +(v_category.value->>'open_responses')::numeric<>(v_category.value->>'responses')::numeric) then
      raise exception 'COINOPS_COORDINATOR_PARTITION_DATA_IO_INCONSISTENT';
    end if;
  end loop;
end;
$$;

create function coinops.record_coordinator_partition_check(p_tenant_id uuid,p_shard_id text,p_observation jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_now timestamptz:=pg_catalog.clock_timestamp();
  v coinops.coordinator_partition_checks%rowtype;
  v_previous coinops.coordinator_partition_checks%rowtype;
  v_status text:='RECORDED';
begin
  perform private.assert_live_coordinator_auth_principal('coinops_coordinator_writer',p_tenant_id,p_shard_id);
  if pg_catalog.jsonb_typeof(p_observation) is distinct from 'object' or pg_catalog.octet_length(p_observation::text)>8192
    or not (p_observation ?& array['invocation_id','release_sha','started_at','finished_at','duration_ms','timeout_ms','outcome','engine_count'])
    or exists(select 1 from pg_catalog.jsonb_object_keys(p_observation)k where k not in
      ('invocation_id','release_sha','started_at','finished_at','duration_ms','timeout_ms','outcome','engine_count',
        'rss_bytes','report_counts','error_codes','data_io')) then
    raise exception 'COINOPS_COORDINATOR_PARTITION_PAYLOAD_INVALID';
  end if;
  if exists(select 1 from pg_catalog.jsonb_each(p_observation)f where f.key in ('duration_ms','timeout_ms','engine_count','rss_bytes')
    and (f.value<>'null'::jsonb or f.key in ('duration_ms','timeout_ms'))
    and (pg_catalog.jsonb_typeof(f.value)<>'number' or f.value::text!~'^[0-9]{1,12}$')) then
    raise exception 'COINOPS_COORDINATOR_PARTITION_PAYLOAD_INVALID';
  end if;

  v.tenant_id:=p_tenant_id;
  v.shard_id:=p_shard_id;
  v.invocation_id:=(p_observation->>'invocation_id')::uuid;
  v.release_sha:=p_observation->>'release_sha';
  v.started_at:=(p_observation->>'started_at')::timestamptz;
  v.finished_at:=(p_observation->>'finished_at')::timestamptz;
  v.duration_ms:=(p_observation->>'duration_ms')::integer;
  v.timeout_ms:=(p_observation->>'timeout_ms')::integer;
  v.outcome:=p_observation->>'outcome';
  v.engine_count:=(p_observation->>'engine_count')::integer;
  v.rss_bytes:=(p_observation->>'rss_bytes')::bigint;
  v.report_counts:=coalesce(p_observation->'report_counts','{}'::jsonb);
  v.data_io:=nullif(p_observation->'data_io','null'::jsonb);
  if v.invocation_id is null or v.release_sha is null or v.release_sha!~'^[0-9a-f]{40}$'
    or not coalesce(pg_catalog.isfinite(v.started_at) and pg_catalog.isfinite(v.finished_at),false)
    or v.finished_at<v.started_at or v.finished_at>v_now+interval '5 seconds'
    or pg_catalog.abs(extract(epoch from (v.finished_at-v.started_at))*1000-v.duration_ms)>3000
    or v.duration_ms not between 0 and 900000 or v.timeout_ms not between 10000 and 600000
    or v.outcome is null or v.outcome not in ('SUCCEEDED','FAILED')
    or v.outcome='SUCCEEDED' and v.engine_count is null
    or v.engine_count not between 0 and 10000 or v.rss_bytes not between 0 and 68719476736 then
    raise exception 'COINOPS_COORDINATOR_PARTITION_PAYLOAD_INVALID';
  end if;
  if pg_catalog.jsonb_typeof(v.report_counts) is distinct from 'object'
    or pg_catalog.jsonb_typeof(coalesce(p_observation->'error_codes','[]'::jsonb)) is distinct from 'array' then
    raise exception 'COINOPS_COORDINATOR_PARTITION_PAYLOAD_INVALID';
  end if;
  if exists(select 1 from pg_catalog.jsonb_each(v.report_counts)c
    where c.key not in ('OK','PASS','FAILED','CRITICAL','RECOVERED','RESTARTED','RETRY','BUSY_OR_INACTIVE',
      'LEASE_BUSY','INACTIVE','ACTIVE','PAUSED','BLOCKED_SAFE','RECOVERING','HEALTHY','DEGRADED','STALE','OFFLINE','UNKNOWN')
      or pg_catalog.jsonb_typeof(c.value)<>'number' or c.value::text!~'^[0-9]{1,6}$')
    or exists(select 1 from pg_catalog.jsonb_array_elements(coalesce(p_observation->'error_codes','[]'::jsonb)) k(code)
      where pg_catalog.jsonb_typeof(k.code)<>'string' or k.code#>>'{}'!~'^(COINOPS|COORDINATOR|WATCHDOG|EXECUTOR)_[A-Z0-9_]{1,100}$')
    or pg_catalog.jsonb_array_length(coalesce(p_observation->'error_codes','[]'::jsonb))>16 then
    raise exception 'COINOPS_COORDINATOR_PARTITION_PAYLOAD_INVALID';
  end if;
  select coalesce(pg_catalog.array_agg(distinct k.code order by k.code),'{}'::text[])
    into v.error_codes from pg_catalog.jsonb_array_elements_text(coalesce(p_observation->'error_codes','[]'::jsonb))k(code);
  perform private.assert_coordinator_partition_data_io(v.data_io);

  select * into v_previous from coinops.coordinator_partition_checks a
    where (a.tenant_id,a.shard_id,a.invocation_id)=(p_tenant_id,p_shard_id,v.invocation_id);
  if found then
    v_status:='REPLAYED';
  else
    if not exists(select 1 from private.expected_coordinator_partitions(p_tenant_id) p where p.shard_id=p_shard_id) then
      return pg_catalog.jsonb_build_object('status','IGNORED');
    end if;
    if v.finished_at<v_now-interval '15 minutes' then
      raise exception 'COINOPS_COORDINATOR_PARTITION_STALE_OBSERVATION';
    end if;
    insert into coinops.coordinator_partition_checks
      (tenant_id,shard_id,invocation_id,release_sha,started_at,finished_at,recorded_at,
        duration_ms,timeout_ms,outcome,engine_count,rss_bytes,report_counts,error_codes,data_io)
    values(v.tenant_id,v.shard_id,v.invocation_id,v.release_sha,v.started_at,v.finished_at,v_now,
      v.duration_ms,v.timeout_ms,v.outcome,v.engine_count,v.rss_bytes,v.report_counts,v.error_codes,v.data_io)
    on conflict(tenant_id,shard_id,invocation_id) do nothing returning * into v_previous;
    if not found then
      select * into strict v_previous from coinops.coordinator_partition_checks a
        where (a.tenant_id,a.shard_id,a.invocation_id)=(p_tenant_id,p_shard_id,v.invocation_id);
      v_status:='REPLAYED';
    else
      delete from coinops.coordinator_partition_checks a where a.tenant_id=p_tenant_id and a.shard_id=p_shard_id and a.invocation_id in (
        select x.invocation_id from coinops.coordinator_partition_checks x
        where x.tenant_id=p_tenant_id and x.shard_id=p_shard_id and x.finished_at<v_now-interval '24 hours'
        order by x.finished_at,x.invocation_id limit 120);
    end if;
  end if;
  if (pg_catalog.to_jsonb(v_previous)-'recorded_at') is distinct from (pg_catalog.to_jsonb(v)-'recorded_at') then
    raise exception 'COINOPS_COORDINATOR_PARTITION_REPLAY_MISMATCH';
  end if;
  return pg_catalog.jsonb_build_object('status',v_status,'recorded_at',v_previous.recorded_at);
end;
$$;

create function private.read_coordinator_partition_health(p_tenant_id uuid,p_now timestamptz)
returns setof jsonb language plpgsql stable set search_path='' as $$
declare
  p record; v_latest coinops.coordinator_partition_checks%rowtype;
  v_state text;v_confirmed timestamptz;v_failures integer;v_total integer;v_first timestamptz;v_slow integer;
begin
  for p in select * from private.expected_coordinator_partitions(p_tenant_id) order by shard_id loop
    v_state:='OK';
    select * into v_latest from coinops.coordinator_partition_checks a
      where a.tenant_id=p_tenant_id and a.shard_id=p.shard_id and a.finished_at>=p.expected_since
      order by a.finished_at desc,a.invocation_id desc limit 1;
    if not found then
      v_state:=case when p_now-p.expected_since<=interval '150 seconds' then 'WARMING_UP' else 'MISSING' end;
    elsif v_latest.finished_at>p_now+interval '5 seconds' then v_state:='UNKNOWN';
    elsif p_now-v_latest.finished_at>interval '150 seconds' then v_state:='MISSING';
    elsif v_latest.engine_count is not null and v_latest.engine_count<>p.engine_count then
      v_state:='UNKNOWN';
    elsif v_latest.outcome='FAILED' and v_latest.engine_count is null then
      select count(*) filter(where f.outcome='FAILED' and f.engine_count is null),count(*),min(f.finished_at)
        into v_failures,v_total,v_first from (
          select a.outcome,a.engine_count,a.finished_at from coinops.coordinator_partition_checks a
          where a.tenant_id=p_tenant_id and a.shard_id=p.shard_id and a.finished_at>=p.expected_since
          order by a.finished_at desc,a.invocation_id desc limit 4)f;
      if v_failures>=3 and v_failures=v_total and v_latest.finished_at-v_first>=interval '120 seconds' then
        v_state:='ROOT_FAILURE';
      end if;
    elsif v_latest.duration_ms>=v_latest.timeout_ms*0.9 then
      select count(*) filter(where s.duration_ms>=s.timeout_ms*0.9) into v_slow from (
        select a.duration_ms,a.timeout_ms from coinops.coordinator_partition_checks a
        where a.tenant_id=p_tenant_id and a.shard_id=p.shard_id and a.finished_at>=p.expected_since
        order by a.finished_at desc,a.invocation_id desc limit 3)s;
      if v_slow=3 then v_state:='SLOW';end if;
    end if;
    -- Recovery of the shared episode requires a completed scan from each
    -- expected partition. A newer failed invocation cannot resolve it.
    select a.finished_at into v_confirmed from coinops.coordinator_partition_checks a
      where a.tenant_id=p_tenant_id and a.shard_id=p.shard_id and a.finished_at>=p.expected_since
        and a.finished_at<=p_now+interval '5 seconds' and a.engine_count=p.engine_count
      order by a.finished_at desc,a.invocation_id desc limit 1;
    return next pg_catalog.jsonb_build_object('source','NODE_COORDINATOR','shard_id',p.shard_id,'state',v_state,
      'deadline_seconds',150,'last_completed_at',v_latest.finished_at,'confirmed_at',v_confirmed,
      'engine_count',p.engine_count,'reported_engine_count',v_latest.engine_count);
  end loop;
end;
$$;

-- Existing pooled observers can already reference the public function's OID.
-- Preserve it. Copy the original definition by replacing only its validated
-- declaration prefix, then enrich LIVE execution through that same OID.
do $legacy$
declare
  v_header constant text:='CREATE OR REPLACE FUNCTION coinops.read_operational_job_health(';
  v_definition text:=pg_catalog.pg_get_functiondef('coinops.read_operational_job_health(uuid)'::pg_catalog.regprocedure);
begin
  if pg_catalog.left(v_definition,pg_catalog.length(v_header)) is distinct from v_header then
    raise exception 'COINOPS_COORDINATOR_LIVENESS_LEGACY_CONTRACT_CHANGED';
  end if;
  execute 'CREATE FUNCTION private.read_operational_job_health_legacy('||
    pg_catalog.substr(v_definition,pg_catalog.length(v_header)+1);
end;
$legacy$;

create or replace function coinops.read_operational_job_health(p_tenant_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  v_now timestamptz:=pg_catalog.statement_timestamp();
  v_legacy jsonb;v_legacy_live jsonb;v_partitions jsonb;v_parts jsonb;v_live jsonb;v_jobs jsonb;
  v_legacy_expected boolean;v_state text;v_all text;v_completed timestamptz;
begin
  v_legacy:=private.read_operational_job_health_legacy(p_tenant_id);
  if pg_catalog.jsonb_array_length(v_legacy->'jobs')=0 then return v_legacy;end if;
  select pg_catalog.jsonb_agg(p.part) into v_partitions from private.read_coordinator_partition_health(p_tenant_id,v_now)p(part);
  if v_partitions is null then return v_legacy;end if;
  select exists(select 1 from coinops.trading_engines e
    join coinops.robot_v1_live_runs r on r.trading_engine_id=e.id
    left join coinops.live_coordinator_authorities a on a.trading_engine_id=e.id and a.tenant_id=p_tenant_id
    where r.tenant_id=p_tenant_id and r.status in ('ACTIVE','PAUSED') and e.environment='REAL' and e.status='ACTIVE'
      and a.assigned_source is distinct from 'NODE_COORDINATOR') into v_legacy_expected;
  v_parts:=v_partitions;
  if v_legacy_expected then
    select j.part into strict v_legacy_live from pg_catalog.jsonb_array_elements(v_legacy->'jobs')j(part)
      where j.part->>'job_name'='live-execution';
    v_parts:=v_parts||pg_catalog.jsonb_build_array(v_legacy_live||pg_catalog.jsonb_build_object(
      'source','VERCEL','confirmed_at',v_legacy_live->'last_completed_at'));
  end if;
  select p.part->>'state' into v_state from pg_catalog.jsonb_array_elements(v_parts)p(part) order by
    case p.part->>'state' when 'MISSING' then 0 when 'ROOT_FAILURE' then 1 when 'UNKNOWN' then 2
      when 'SLOW' then 3 when 'WARMING_UP' then 4 else 5 end limit 1;
  select case when count(*)=count(p.part->>'confirmed_at') then min((p.part->>'confirmed_at')::timestamptz) end
    into v_completed from pg_catalog.jsonb_array_elements(v_parts)p(part);
  v_live:=pg_catalog.jsonb_build_object('job_name','live-execution','state',v_state,'deadline_seconds',150,
    'last_completed_at',v_completed,'partitions',v_parts);
  select pg_catalog.jsonb_agg(case when j.part->>'job_name'='live-execution' then v_live else j.part end order by j.pos)
    into v_jobs from pg_catalog.jsonb_array_elements(v_legacy->'jobs') with ordinality j(part,pos);
  select case when pg_catalog.bool_or(j.part->>'state' in ('MISSING','ROOT_FAILURE','SLOW','UNKNOWN')) then 'UNAVAILABLE'
    when pg_catalog.bool_or(j.part->>'state'='WARMING_UP') then 'WARMING_UP' else 'OK' end
    into v_all from pg_catalog.jsonb_array_elements(v_jobs)j(part);
  return v_legacy||pg_catalog.jsonb_build_object('status',v_all,'jobs',v_jobs);
end;
$$;

revoke all on function private.stamp_coordinator_assignment(),private.expected_coordinator_partitions(uuid),
  private.assert_coordinator_partition_data_io(jsonb),private.read_coordinator_partition_health(uuid,timestamptz),
  private.read_operational_job_health_legacy(uuid)
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
revoke all on function coinops.record_coordinator_partition_check(uuid,text,jsonb),coinops.read_operational_job_health(uuid)
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function coinops.record_coordinator_partition_check(uuid,text,jsonb) to coinops_coordinator_writer;
grant execute on function coinops.read_operational_job_health(uuid) to service_role;
comment on table coinops.coordinator_partition_checks is
  'One sanitized receipt per tenant/coordinator partition/invocation. Decoded payload is not billable egress.';
notify pgrst,'reload schema';
commit;
