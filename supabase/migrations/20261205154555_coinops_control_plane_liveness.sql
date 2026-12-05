-- CoinOps / otdfpmsegjxpqrzisfmi / coinops. Technical continuity only.
-- No financial state, strategy, order, engine gate or Watchdog incident is changed.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

create index operational_job_audits_completion on coinops.operational_job_audits(tenant_id,job_name,recorded_at desc,invocation_id desc);
create table coinops.operational_job_monitor_state(
 tenant_id uuid primary key,
 armed_at timestamptz not null default clock_timestamp()
);
-- Durable first activation; a deploy/reload/GET can never reset this anchor.
insert into coinops.operational_job_monitor_state(tenant_id,armed_at)
 select t.tenant_id,coalesce((select recorded_at from coinops.operational_job_audits a
   where a.tenant_id=t.tenant_id order by recorded_at,invocation_id limit 1),clock_timestamp())
 from(select distinct tenant_id from coinops.operators where tenant_id is not null)t;
create table coinops.operational_job_incidents(
 id uuid primary key default gen_random_uuid(),
 tenant_id uuid not null references coinops.operational_job_monitor_state(tenant_id),
 job_name text not null check(job_name in ('live-execution','live-monitor','coinops-watchdog','coinops-capacity','coinops-push')),
 condition_code text not null check(condition_code in ('MISSING','ROOT_FAILURE','SLOW','UNKNOWN')),
 opened_at timestamptz not null default clock_timestamp(),
 last_seen_at timestamptz not null default clock_timestamp(),
 resolved_at timestamptz,
 unique(id,tenant_id)
);
create unique index operational_job_one_open_incident on coinops.operational_job_incidents(tenant_id,job_name) where resolved_at is null;
create index operational_job_incidents_timeline on coinops.operational_job_incidents(tenant_id,opened_at desc);
create table coinops.operational_job_deliveries(
 id uuid primary key default gen_random_uuid(),
 tenant_id uuid not null,
 incident_id uuid not null,
 operator_id uuid not null references coinops.operators(id),
 subscription_id uuid not null references coinops.operator_push_subscriptions(id),
 status text not null default 'PENDING' check(status in ('PENDING','SENDING','SENT','FAILED','EXPIRED')),
 attempt_count integer not null default 0 check(attempt_count between 0 and 3),
 next_attempt_at timestamptz not null default clock_timestamp(),
 lease_token uuid,
 lease_until timestamptz,
 completion_outcome text check(completion_outcome in ('ACCEPTED','REJECTED','UNKNOWN')),
 provider_status integer check(provider_status between 400 and 599),
 error_code text,
 created_at timestamptz not null default clock_timestamp(),
 sent_at timestamptz,
 foreign key(incident_id,tenant_id) references coinops.operational_job_incidents(id,tenant_id),
 unique(incident_id,subscription_id)
);
create index operational_job_deliveries_pending on coinops.operational_job_deliveries(tenant_id,status,next_attempt_at,created_at);
alter table coinops.operational_job_monitor_state enable row level security;
alter table coinops.operational_job_monitor_state force row level security;
alter table coinops.operational_job_incidents enable row level security;
alter table coinops.operational_job_incidents force row level security;
alter table coinops.operational_job_deliveries enable row level security;
alter table coinops.operational_job_deliveries force row level security;
revoke all on coinops.operational_job_monitor_state,coinops.operational_job_incidents,coinops.operational_job_deliveries from public,anon,authenticated,service_role;
grant select on coinops.operational_job_monitor_state,coinops.operational_job_incidents,coinops.operational_job_deliveries to service_role;

-- Read-only bounded health snapshot, shared by the observers and public status
-- adapter. Startup grace is explicit; missing anchor/DB evidence is UNKNOWN.
create function coinops.read_operational_job_health(p_tenant_id uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare
 v_now timestamptz:=statement_timestamp(); v_armed timestamptz;
 v_policy record; v_latest coinops.operational_job_audits%rowtype;
 v_state text; v_all text:='OK'; v_jobs jsonb:='[]'::jsonb;
 v_failures integer; v_first_failure timestamptz;v_slow integer;v_samples integer;
begin
 if p_tenant_id is null or not exists(select 1 from coinops.operators where tenant_id=p_tenant_id)
 then raise exception 'COINOPS_JOB_MONITOR_SCOPE_INVALID'; end if;
 select armed_at into v_armed from coinops.operational_job_monitor_state where tenant_id=p_tenant_id;
 if v_armed is null or v_armed>v_now+interval '5 seconds' then
  return jsonb_build_object('status','UNKNOWN','observed_at',v_now,'jobs','[]'::jsonb);
 end if;
 for v_policy in select * from(values
   ('live-execution',420,300000),('live-monitor',21720,60000),('coinops-watchdog',180,60000),('coinops-capacity',180,60000),('coinops-push',180,60000)
  )p(job_name,deadline_seconds,max_duration_ms) loop
  v_latest:=null; v_state:='OK';
  select * into v_latest from coinops.operational_job_audits
   where tenant_id=p_tenant_id and job_name=v_policy.job_name order by recorded_at desc,invocation_id desc limit 1;
  if v_latest.invocation_id is null then
   v_state:=case when v_now-v_armed<=make_interval(secs=>v_policy.deadline_seconds)then 'WARMING_UP' else 'MISSING' end;
  elsif v_latest.recorded_at>v_now+interval '5 seconds' then v_state:='UNKNOWN';
  elsif v_now-v_latest.recorded_at>make_interval(secs=>v_policy.deadline_seconds) then v_state:='MISSING';
  elsif v_latest.outcome='FAILED' and v_latest.engine_count is null then
   -- A failed engine report is NOT a coordinator outage. Only three consecutive
   -- root failures spanning >=120s qualify; existing financial push stays intact.
   select count(*)filter(where outcome='FAILED' and engine_count is null),min(recorded_at),count(*)
    into v_failures,v_first_failure,v_samples from(select outcome,engine_count,recorded_at
      from coinops.operational_job_audits where tenant_id=p_tenant_id and job_name=v_policy.job_name
      order by recorded_at desc,invocation_id desc limit 4)x;
   if v_failures>=3 and v_failures=v_samples and v_latest.recorded_at-v_first_failure>=interval '120 seconds' then v_state:='ROOT_FAILURE'; end if;
  elsif v_latest.duration_ms>=v_policy.max_duration_ms*0.9 then
   -- Technical timeout headroom only, not a CPU measurement or trading gate.
   select count(*)filter(where duration_ms>=v_policy.max_duration_ms*0.9)into v_slow
    from(select duration_ms from coinops.operational_job_audits where tenant_id=p_tenant_id
     and job_name=v_policy.job_name order by recorded_at desc,invocation_id desc limit 3)x;
   if v_slow=3 then v_state:='SLOW';end if;
  end if;
  if v_state in('MISSING','ROOT_FAILURE','SLOW','UNKNOWN')then v_all:='UNAVAILABLE';
  elsif v_state='WARMING_UP' and v_all='OK'then v_all:='WARMING_UP';end if;
  v_jobs:=v_jobs||jsonb_build_array(jsonb_build_object('job_name',v_policy.job_name,'state',v_state,
    'deadline_seconds',v_policy.deadline_seconds,'last_completed_at',v_latest.recorded_at));
 end loop;
 return jsonb_build_object('status',v_all,'observed_at',v_now,'jobs',v_jobs);
end $$;

-- Independent technical episodes/outbox: never forge a financial alert or
-- weaken the current engine Watchdog freshness/ownership policy.
create function coinops.observe_operational_job_liveness(p_tenant_id uuid,p_observer text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_health jsonb;v_job jsonb;v_now timestamptz:=clock_timestamp();v_targets text[];v_changes integer:=0;v_count integer;
begin
 if p_observer not in('coinops-push','coinops-capacity') or p_observer is null then raise exception 'COINOPS_JOB_OBSERVER_INVALID';end if;
 if p_tenant_id is null or not exists(select 1 from coinops.operators where tenant_id=p_tenant_id)then raise exception 'COINOPS_JOB_MONITOR_SCOPE_INVALID';end if;
 insert into coinops.operational_job_monitor_state(tenant_id,armed_at)
  values(p_tenant_id,coalesce((select recorded_at from coinops.operational_job_audits where tenant_id=p_tenant_id
   order by recorded_at,invocation_id limit 1),v_now))on conflict(tenant_id)do nothing;
 v_health:=coinops.read_operational_job_health(p_tenant_id);
 if not pg_try_advisory_xact_lock(hashtextextended('COINOPS_JOB_OBSERVE:'||p_tenant_id::text,0))then return jsonb_build_object('status','BUSY');end if;
 v_targets:=case when p_observer='coinops-push' then array['live-execution','live-monitor','coinops-watchdog','coinops-capacity'] else array['coinops-push']end;
 for v_job in select value from jsonb_array_elements(v_health->'jobs') where value->>'job_name'=any(v_targets)loop
  if v_job->>'state' in('MISSING','ROOT_FAILURE','SLOW','UNKNOWN')then
   insert into coinops.operational_job_incidents(tenant_id,job_name,condition_code)
    values(p_tenant_id,v_job->>'job_name',v_job->>'state')
    on conflict(tenant_id,job_name)where resolved_at is null do nothing;
   get diagnostics v_count=row_count;v_changes:=v_changes+v_count;
   update coinops.operational_job_incidents set last_seen_at=v_now
    where tenant_id=p_tenant_id and job_name=v_job->>'job_name' and resolved_at is null
     and last_seen_at<v_now-interval '60 seconds';
   insert into coinops.operational_job_deliveries(tenant_id,incident_id,operator_id,subscription_id)
    select i.tenant_id,i.id,o.id,s.id from coinops.operational_job_incidents i
     join coinops.operators o on o.tenant_id=i.tenant_id and o.status='ACTIVE'
     join coinops.operator_push_subscriptions s on s.operator_id=o.id and s.user_id=o.user_id and s.enabled
     where i.tenant_id=p_tenant_id and i.job_name=v_job->>'job_name' and i.resolved_at is null
    on conflict(incident_id,subscription_id)do nothing;
  elsif v_job->>'state'='OK'then
   update coinops.operational_job_incidents set resolved_at=v_now,last_seen_at=v_now
    where tenant_id=p_tenant_id and job_name=v_job->>'job_name' and resolved_at is null
     and (v_job->>'last_completed_at')::timestamptz>opened_at;
   get diagnostics v_count=row_count;v_changes:=v_changes+v_count;
  end if;
 end loop;
 update coinops.operational_job_deliveries d set status='EXPIRED',error_code='INCIDENT_RECOVERED'
  from coinops.operational_job_incidents i where d.incident_id=i.id and d.tenant_id=p_tenant_id
   and i.resolved_at is not null and d.status='PENDING';
 update coinops.operational_job_deliveries set status='FAILED',completion_outcome='UNKNOWN',
  error_code='DELIVERY_OUTCOME_UNKNOWN',lease_until=null
  where tenant_id=p_tenant_id and status='SENDING' and lease_until<v_now;
 update coinops.operational_job_deliveries d set status='EXPIRED',error_code='SUBSCRIPTION_SCOPE_INACTIVE'
  where d.tenant_id=p_tenant_id and d.status='PENDING' and not exists(
   select 1 from coinops.operators o join coinops.operator_push_subscriptions s
    on s.operator_id=o.id and s.user_id=o.user_id and s.enabled
   where o.id=d.operator_id and o.tenant_id=d.tenant_id and o.status='ACTIVE' and s.id=d.subscription_id);
 return jsonb_build_object('status',v_health->>'status','transitions',v_changes,'delivery_pending',exists(
  select 1 from coinops.operational_job_deliveries d join coinops.operational_job_incidents i on i.id=d.incident_id
   where d.tenant_id=p_tenant_id and d.status='PENDING' and d.next_attempt_at<=v_now
    and i.resolved_at is null and i.job_name=any(v_targets)));
end $$;

create function coinops.claim_operational_job_delivery(p_tenant_id uuid,p_observer text,p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_now timestamptz:=clock_timestamp();v_health jsonb;v_targets text[];v_row record;
begin
 if p_observer not in('coinops-push','coinops-capacity') or p_observer is null or p_lease_token is null then raise exception 'COINOPS_JOB_OBSERVER_INVALID';end if;
 v_health:=coinops.read_operational_job_health(p_tenant_id);
 v_targets:=case when p_observer='coinops-push' then array['live-execution','live-monitor','coinops-watchdog','coinops-capacity'] else array['coinops-push']end;
 -- Expired sender might already have reached the provider. Never replay it.
 update coinops.operational_job_deliveries set status='FAILED',completion_outcome='UNKNOWN',error_code='DELIVERY_OUTCOME_UNKNOWN',lease_until=null
  where tenant_id=p_tenant_id and status='SENDING' and lease_until<v_now;
 select d.id,d.incident_id,i.job_name,i.condition_code,i.opened_at,s.endpoint,s.p256dh,s.auth_secret into v_row
  from coinops.operational_job_deliveries d
  join coinops.operational_job_incidents i on i.id=d.incident_id and i.tenant_id=d.tenant_id
  join coinops.operators o on o.id=d.operator_id and o.tenant_id=d.tenant_id and o.status='ACTIVE'
  join coinops.operator_push_subscriptions s on s.id=d.subscription_id and s.operator_id=o.id and s.user_id=o.user_id and s.enabled
  where d.tenant_id=p_tenant_id and d.status='PENDING' and d.next_attempt_at<=v_now and d.attempt_count<3
   and i.resolved_at is null and i.job_name=any(v_targets)
   and exists(select 1 from jsonb_array_elements(v_health->'jobs')j where j->>'job_name'=i.job_name
     and j->>'state' in('MISSING','ROOT_FAILURE','SLOW','UNKNOWN'))
  order by d.created_at,d.id limit 1 for update of d skip locked;
 if not found then return null;end if;
 update coinops.operational_job_deliveries set status='SENDING',attempt_count=attempt_count+1,
  lease_token=p_lease_token,lease_until=v_now+interval '90 seconds',completion_outcome=null,provider_status=null,error_code=null where id=v_row.id;
 return jsonb_build_object('id',v_row.id,'incident_id',v_row.incident_id,'job_name',v_row.job_name,
  'condition_code',v_row.condition_code,'opened_at',v_row.opened_at,'endpoint',v_row.endpoint,'p256dh',v_row.p256dh,'auth_secret',v_row.auth_secret);
end $$;

create function coinops.finish_operational_job_delivery(p_tenant_id uuid,p_delivery_id uuid,p_lease_token uuid,p_outcome text,p_provider_status integer default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare v_row coinops.operational_job_deliveries%rowtype;v_now timestamptz:=clock_timestamp();v_retry boolean;
begin
 if p_outcome not in('ACCEPTED','REJECTED','UNKNOWN')or p_outcome is null
   or p_outcome='REJECTED'and(p_provider_status is null or p_provider_status not between 400 and 599)
   or p_outcome<>'REJECTED'and p_provider_status is not null then raise exception 'COINOPS_JOB_DELIVERY_OUTCOME_INVALID';end if;
 select * into v_row from coinops.operational_job_deliveries where tenant_id=p_tenant_id and id=p_delivery_id for update;
 if not found or v_row.lease_token is distinct from p_lease_token then raise exception 'COINOPS_JOB_DELIVERY_CLAIM_MISMATCH';end if;
 if v_row.status<>'SENDING'then
  if v_row.completion_outcome=p_outcome and v_row.provider_status is not distinct from p_provider_status then return false;end if;
  raise exception 'COINOPS_JOB_DELIVERY_REPLAY_MISMATCH';
 end if;
 if v_row.lease_until<v_now then
  update coinops.operational_job_deliveries set status='FAILED',completion_outcome='UNKNOWN',error_code='DELIVERY_OUTCOME_UNKNOWN',lease_until=null where id=v_row.id;
  return false;
 end if;
 v_retry:=p_outcome='REJECTED'and p_provider_status in(429,500,502,503,504)and v_row.attempt_count<3;
 update coinops.operational_job_deliveries set
  status=case when p_outcome='ACCEPTED'then 'SENT' when v_retry then 'PENDING' when p_provider_status in(404,410)then 'EXPIRED' else 'FAILED'end,
  completion_outcome=p_outcome,provider_status=p_provider_status,lease_until=null,
  next_attempt_at=case when v_retry then v_now+interval '30 seconds'*power(2,v_row.attempt_count-1)else next_attempt_at end,
  sent_at=case when p_outcome='ACCEPTED'then v_now else null end,
  error_code=case when p_outcome='ACCEPTED'then null when p_outcome='UNKNOWN'then 'DELIVERY_OUTCOME_UNKNOWN' else 'PROVIDER_REJECTED_HTTP_'||p_provider_status::text end
 where id=v_row.id;
 return true;
end $$;

revoke all on function coinops.read_operational_job_health(uuid),coinops.observe_operational_job_liveness(uuid,text),
 coinops.claim_operational_job_delivery(uuid,text,uuid),coinops.finish_operational_job_delivery(uuid,uuid,uuid,text,integer) from public,anon,authenticated;
grant execute on function coinops.read_operational_job_health(uuid),coinops.observe_operational_job_liveness(uuid,text),
 coinops.claim_operational_job_delivery(uuid,text,uuid),coinops.finish_operational_job_delivery(uuid,uuid,uuid,text,integer) to service_role;
comment on table coinops.operational_job_incidents is 'Technical cron continuity episodes only; never an engine/financial incident or trading authorization.';
commit;
