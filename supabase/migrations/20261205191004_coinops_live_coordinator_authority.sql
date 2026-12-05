begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

create role coinops_coordinator_writer nologin noinherit nobypassrls;
create role coinops_executor_fence nologin noinherit nobypassrls;
grant coinops_coordinator_writer, coinops_executor_fence to authenticator;
grant usage on schema coinops to coinops_coordinator_writer, coinops_executor_fence;

create table coinops.live_coordinator_authorities (
  trading_engine_id uuid primary key references coinops.trading_engines(id) on delete restrict,
  tenant_id uuid not null,
  shard_id text not null references coinops.executor_shards(id) on delete restrict,
  assigned_source text not null check (assigned_source in ('VERCEL','NODE_COORDINATOR')),
  pending_source text check (pending_source in ('VERCEL','NODE_COORDINATOR')),
  state text not null check (state in ('IDLE','PREPARING','ACTIVE','DRAINING')),
  generation bigint not null default 0 check (generation between 0 and 9007199254740991),
  run_id uuid,
  owner_id uuid,
  control boolean not null default false,
  handle_sha256 bytea check (pg_catalog.octet_length(handle_sha256)=32),
  expires_at timestamptz,
  barrier_acked_at timestamptz,
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  check ((state='DRAINING') = (pending_source is not null)),
  check (pending_source is distinct from assigned_source),
  check ((run_id is null) = (owner_id is null) and (owner_id is null) = (expires_at is null)
    and (owner_id is null) = (handle_sha256 is null) and (owner_id is not null or not control)),
  check ((state<>'IDLE' or owner_id is null) and (state not in ('PREPARING','ACTIVE') or owner_id is not null)),
  check ((barrier_acked_at is null or owner_id is not null)
    and (state<>'ACTIVE' or barrier_acked_at is not null) and (state<>'PREPARING' or barrier_acked_at is null))
);
alter table coinops.live_coordinator_authorities enable row level security;
alter table coinops.live_coordinator_authorities force row level security;
revoke all on table coinops.live_coordinator_authorities
  from public, anon, authenticated, service_role, coinops_coordinator_writer, coinops_executor_fence;

-- Runtime roles receive narrow RPC permissions only. The project JWT verifier
-- authenticates role, tenant, shard and expiry. A caller-supplied source or
-- header never substitutes for the PostgREST role or the canonical run lease.
create function private.coinops_coordinator_assert_principal(p_role text, p_tenant uuid, p_shard text)
returns void language plpgsql stable set search_path='' as $$
begin
  if pg_catalog.current_setting('role', true) is distinct from p_role then
    raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';
  end if;
  if p_role='service_role' then return; end if;
  perform private.assert_live_coordinator_auth_principal(p_role,p_tenant,p_shard);
end;
$$;

create function private.coinops_coordinator_payload(a coinops.live_coordinator_authorities)
returns jsonb language sql stable set search_path='' as $$
  select pg_catalog.jsonb_build_object('run_id',a.run_id,'tenant_id',a.tenant_id,'trading_engine_id',a.trading_engine_id,
    'shard_id',a.shard_id,'owner_id',a.owner_id,'source',case when a.control then 'VERCEL' else a.assigned_source end,
    'assigned_source',a.assigned_source,'control',a.control,'generation',a.generation,
    'expires_at',a.expires_at,'state',a.state,'pending_source',a.pending_source);
$$;

create function private.coinops_coordinator_matches(a coinops.live_coordinator_authorities,
  r coinops.robot_v1_live_runs, p_scope jsonb, p_handle text, p_now timestamptz)
returns boolean language sql stable set search_path='' as $$
  select coalesce(a.run_id=r.id and a.tenant_id=r.tenant_id and a.trading_engine_id=r.trading_engine_id
    and a.owner_id=r.lease_owner and a.expires_at=r.lease_until and a.expires_at>p_now
    and p_scope->>'owner_id'=a.owner_id::text and p_scope->>'generation'=a.generation::text
    and p_scope->>'run_id'=a.run_id::text and p_scope->>'tenant_id'=a.tenant_id::text
    and p_scope->>'trading_engine_id'=a.trading_engine_id::text and p_scope->>'shard_id'=a.shard_id
    and coalesce(p_scope->'control','false'::jsonb)=pg_catalog.to_jsonb(a.control)
    and p_scope->>'source'=case when a.control then 'VERCEL' else a.assigned_source end
    and a.handle_sha256=case when p_handle~'^[0-9a-f]{64}$'
      then pg_catalog.sha256(pg_catalog.decode(p_handle,'hex')) end,false);
$$;

-- Enrollment is the only unfenced-to-fenced transition. The service
-- controller supplies the verified native rollout time and current LOT_SIZE.
-- SQL verifies settled state itself while the run and engine writer locks hold.
create function private.coinops_coordinator_assert_enrollment(p_run coinops.robot_v1_live_runs,
  p_scope jsonb,p_now timestamptz)
returns void language plpgsql stable set search_path='' as $$
declare
  e coinops.trading_engines%rowtype;
  v_reconciled_after timestamptz;
  v_step numeric;
begin
  if pg_catalog.jsonb_typeof(p_scope->'reconciled_after') is distinct from 'string'
    or pg_catalog.jsonb_typeof(p_scope->'quantity_step') is distinct from 'number' then
    raise exception 'COINOPS_COORDINATOR_ENROLL_EVIDENCE_REQUIRED';
  end if;
  v_reconciled_after := (p_scope->>'reconciled_after')::timestamptz;
  v_step := (p_scope->>'quantity_step')::numeric;
  if not pg_catalog.isfinite(v_reconciled_after) or v_reconciled_after>=p_now
    or v_step<=0 or v_step>1 then raise exception 'COINOPS_COORDINATOR_ENROLL_EVIDENCE_INVALID'; end if;
  select * into strict e from coinops.trading_engines where id=p_run.trading_engine_id;
  if (e.operator_id,e.exchange_account_id,e.symbol,e.quote_asset,e.slot_count) is distinct from
      (p_run.operator_id,p_run.exchange_account_id,p_run.symbol,p_run.quote_asset,p_run.slot_count)
    or e.status<>'ACTIVE' or e.order_owner_prefix is null or e.strategy_config_pending
    or p_run.last_error is not null or p_run.reconciliation_checkpoint is not null
    or p_run.last_reconciled_at is null or p_run.last_reconciled_at<=v_reconciled_after
    or p_run.last_reconciled_at<p_now-interval '150 seconds' or p_run.last_reconciled_at>p_now
    or not exists(select 1 from coinops.robot_v1_live_events v
      where v.run_id=p_run.id and v.trading_engine_id=e.id and v.tenant_id=p_run.tenant_id
        and v.event_type='RECONCILED' and v.observed_at>v_reconciled_after
        and v.observed_at between p_now-interval '150 seconds' and p_run.last_reconciled_at)
    or exists(select 1 from coinops.robot_v1_live_alerts a
      where a.trading_engine_id=e.id and a.severity='CRITICAL' and a.resolved_at is null) then
    raise exception 'COINOPS_COORDINATOR_ENROLL_RECONCILIATION_REQUIRED';
  end if;

  if exists(select 1 from coinops.strategy_bulk_engine_updates u where u.trading_engine_id=e.id
      and u.status in ('PENDING','APPLYING','BLOCKED_SAFE'))
    or exists(select 1 from coinops.account_order_budget_reservations b where b.trading_engine_id=e.id
      and b.acknowledged_at is null)
    or exists(select 1 from coinops.robot_v1_strategy_decisions d where d.trading_engine_id=e.id
      and d.environment='REAL' and d.action_type in
        ('OPEN_INITIAL_MARKET','OPEN_ENTRY_MARKET','CREATE_TP','ARM_NEXT_BUY','CANCEL_REPLACE_NEXT_BUY')
      and d.result is distinct from 'COMPLETED') then
    raise exception 'COINOPS_COORDINATOR_ENROLL_UNSETTLED';
  end if;

  if (select count(*) from coinops.robot_v1_live_slots s where s.run_id=p_run.id)<>e.slot_count
    or (select count(distinct s.slot_number) from coinops.robot_v1_live_slots s where s.run_id=p_run.id
      and s.slot_number between 1 and e.slot_count)<>e.slot_count
    or exists(select 1 from coinops.robot_v1_live_slots s where s.run_id=p_run.id
      and (s.trading_engine_id,s.tenant_id,s.operator_id,s.exchange_account_id,s.product_id,s.user_id,s.quote_asset)
        is distinct from (e.id,p_run.tenant_id,p_run.operator_id,p_run.exchange_account_id,
          p_run.product_id,p_run.user_id,p_run.quote_asset))
    or (select count(*) from coinops.robot_v1_live_slot_accounts a where a.trading_engine_id=e.id)<>e.slot_count
    or (select count(distinct a.slot_number) from coinops.robot_v1_live_slot_accounts a where a.trading_engine_id=e.id
      and a.slot_number between 1 and e.slot_count)<>e.slot_count
    or exists(select 1 from coinops.robot_v1_live_slot_accounts a where a.trading_engine_id=e.id
      and (a.tenant_id,a.operator_id,a.exchange_account_id,a.product_id,a.user_id,a.quote_asset)
        is distinct from (p_run.tenant_id,p_run.operator_id,p_run.exchange_account_id,
          p_run.product_id,p_run.user_id,p_run.quote_asset)) then
    raise exception 'COINOPS_COORDINATOR_ENROLL_LEDGER_INCOMPLETE';
  end if;

  if exists(select 1 from coinops.robot_v1_live_orders o
    left join coinops.robot_v1_live_slots s on s.id=o.slot_id and s.run_id=p_run.id
    where o.run_id=p_run.id and (s.id is null or o.slot_number is distinct from s.slot_number
      or o.operation_sequence not between 1 and s.operation_sequence
      or (o.trading_engine_id,o.tenant_id,o.operator_id,o.exchange_account_id,o.product_id,o.user_id,o.quote_asset)
        is distinct from (e.id,p_run.tenant_id,p_run.operator_id,p_run.exchange_account_id,
          p_run.product_id,p_run.user_id,p_run.quote_asset)
      or pg_catalog.left(o.client_order_id,pg_catalog.length(e.order_owner_prefix)) is distinct from e.order_owner_prefix
      or o.status not in ('NEW','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','EXPIRED_IN_MATCH','REJECTED')
      or o.executed_quantity::text in ('NaN','Infinity','-Infinity') or o.fee_base::text in ('NaN','Infinity','-Infinity')
      or o.executed_quantity>0 and o.trades_reconciled is distinct from true
      or (o.executed_quantity>0 or o.submission_guarded_at is not null or o.status in ('NEW','PARTIALLY_FILLED'))
        and (o.exchange_order_id is null or o.exchange_order_id !~ '^[0-9]+$')
      or o.status in ('NEW','PARTIALLY_FILLED') and (o.operation_sequence is distinct from s.operation_sequence
        or o.requested_quantity is null or o.requested_quantity<=o.executed_quantity
        or o.requested_quantity::text in ('NaN','Infinity','-Infinity')
        or o.price is null or o.price<=0 or o.price::text in ('NaN','Infinity','-Infinity')
        or o.side='SELL' and (o.purpose is distinct from 'TP' or s.entry_state is distinct from 'OPEN'))))
    or (select count(*) from coinops.robot_v1_live_orders o where o.run_id=p_run.id and o.side='BUY'
      and o.status in ('NEW','PARTIALLY_FILLED'))>(case p_run.status when 'PAUSED' then 0 else 1 end) then
    raise exception 'COINOPS_COORDINATOR_ENROLL_UNSETTLED';
  end if;

  -- Same base-fee and LOT_SIZE quantization as liveUncoveredQuantity.
  -- A resident TP must also match the remaining rounded slot balance.
  if exists(
    with operations as (
      select o.slot_id,o.operation_sequence,
        count(*) filter (where o.side='SELL' and o.status in ('NEW','PARTIALLY_FILLED')) as active_tp,
        coalesce(sum(o.executed_quantity-o.fee_base) filter (where o.side='BUY'),0) as bought,
        coalesce(sum(o.executed_quantity+o.fee_base) filter (where o.side='SELL'),0) as sold,
        coalesce(sum(o.requested_quantity-o.executed_quantity)
          filter (where o.side='SELL' and o.status in ('NEW','PARTIALLY_FILLED')),0) as resident
      from coinops.robot_v1_live_orders o where o.run_id=p_run.id group by o.slot_id,o.operation_sequence
    )
    select 1 from coinops.robot_v1_live_slots s
    left join operations p on p.slot_id=s.id and p.operation_sequence=s.operation_sequence
    where s.run_id=p_run.id and (s.position_quantity::text in ('NaN','Infinity','-Infinity')
      or s.position_quantity>=v_step and (s.entry_state is distinct from 'OPEN' or p.active_tp is distinct from 1::bigint
        or pg_catalog.abs(p.resident-pg_catalog.floor(s.position_quantity/v_step)*v_step)>0.000000000001
        or p.bought-p.sold-p.resident < -0.0000000001
        or pg_catalog.floor((greatest(0,p.bought-p.sold-p.resident)+0.0000000001)/v_step)>0)
      or s.position_quantity<v_step and coalesce(p.active_tp,0)>0)
  ) then raise exception 'COINOPS_COORDINATOR_ENROLL_TP_UNPROVEN'; end if;
end;
$$;

-- Control plane only. Source assignment is never granted to the Node or
-- executor principal. Rollback is a normal drain to VERCEL with a later fence.
create function coinops.control_live_coordinator_assignment(
  p_action text, p_scope jsonb, p_target_source text default null, p_expected_generation bigint default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_run coinops.robot_v1_live_runs%rowtype;
  v_authority coinops.live_coordinator_authorities%rowtype;
  v_tenant uuid := (p_scope->>'tenant_id')::uuid;
  v_engine uuid := (p_scope->>'trading_engine_id')::uuid;
  v_shard text := p_scope->>'shard_id';
  v_now timestamptz;
begin
  perform private.coinops_coordinator_assert_principal('service_role',v_tenant,v_shard);
  select r.* into v_run from coinops.robot_v1_live_runs r
    where r.id=(p_scope->>'run_id')::uuid and r.tenant_id=v_tenant and r.trading_engine_id=v_engine for update;
  if not found or not exists (
    select 1 from coinops.trading_engines e join coinops.executor_shards s on s.id=e.executor_shard_id
    where e.id=v_engine and e.environment='REAL' and e.executor_shard_id=v_shard and s.enabled
  ) then raise exception 'COINOPS_COORDINATOR_SCOPE_DENIED'; end if;
  select * into v_authority from coinops.live_coordinator_authorities a
    where a.trading_engine_id=v_engine for update;
  v_now := pg_catalog.clock_timestamp();
  if p_action='ENROLL' then
    -- Serialize the first assignment against writes that still see the
    -- legacy no-row state. This lock is not the live lease.
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('coinops-live-coordinator:'||v_engine::text,0));
    select * into v_authority from coinops.live_coordinator_authorities a
      where a.trading_engine_id=v_engine for update;
    v_now := pg_catalog.clock_timestamp();
    if found or p_target_source is distinct from 'VERCEL'
      or v_run.status not in ('ACTIVE','PAUSED')
      or exists (select 1 from coinops.robot_v1_live_runs r
        where r.trading_engine_id=v_engine and r.lease_until>v_now) then
      raise exception 'COINOPS_COORDINATOR_ENROLL_NOT_DRAINED';
    end if;
    perform private.coinops_coordinator_assert_enrollment(v_run,p_scope,v_now);
    insert into coinops.live_coordinator_authorities(trading_engine_id,tenant_id,shard_id,assigned_source,state)
      values(v_engine,v_tenant,v_shard,'VERCEL','IDLE') returning * into v_authority;
  elsif not found or (v_authority.tenant_id,v_authority.shard_id) is distinct from (v_tenant,v_shard)
    or p_expected_generation is distinct from v_authority.generation then
    raise exception 'COINOPS_COORDINATOR_ASSIGNMENT_CHANGED';
  elsif p_action='DRAIN' then
    if p_target_source is null or p_target_source not in ('VERCEL','NODE_COORDINATOR')
      or p_target_source=v_authority.assigned_source
      or (v_authority.state='DRAINING' and v_authority.pending_source is distinct from p_target_source) then
      raise exception 'COINOPS_COORDINATOR_HANDOFF_INVALID';
    end if;
    if p_scope ? 'require_idle' and pg_catalog.jsonb_typeof(p_scope->'require_idle')<>'boolean' then
      raise exception 'COINOPS_COORDINATOR_HANDOFF_INVALID';
    end if;
    if p_scope->'require_idle'='true'::jsonb and (v_authority.owner_id is not null
      or exists(select 1 from coinops.robot_v1_live_runs r
        where r.trading_engine_id=v_engine and r.lease_until>v_now)) then
      raise exception 'COINOPS_COORDINATOR_HANDOFF_NOT_DRAINED';
    end if;
    update coinops.live_coordinator_authorities
      set state='DRAINING',pending_source=p_target_source,updated_at=v_now
      where trading_engine_id=v_engine returning * into v_authority;
  elsif p_action='FINISH_DRAIN' then
    if v_authority.state<>'DRAINING' or p_target_source is distinct from v_authority.pending_source
      or v_authority.expires_at>v_now
      or exists (select 1 from coinops.robot_v1_live_runs r
        where r.trading_engine_id=v_engine and r.lease_until>v_now) then
      raise exception 'COINOPS_COORDINATOR_HANDOFF_NOT_DRAINED';
    end if;
    update coinops.live_coordinator_authorities
      set state='IDLE',assigned_source=p_target_source,pending_source=null,run_id=null,
        owner_id=null,control=false,handle_sha256=null,expires_at=null,barrier_acked_at=null,updated_at=v_now
      where trading_engine_id=v_engine returning * into v_authority;
  else
    raise exception 'COINOPS_COORDINATOR_ACTION_INVALID';
  end if;
  return private.coinops_coordinator_payload(v_authority);
end;
$$;

-- The web backend and exact shard writer can inspect metadata. Only the web
-- may interpret an absent assignment as the legacy execution path.
create function coinops.read_live_coordinator_assignment(p_scope jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  v_authority coinops.live_coordinator_authorities%rowtype;
  v_tenant uuid := (p_scope->>'tenant_id')::uuid;
  v_engine uuid := (p_scope->>'trading_engine_id')::uuid;
  v_shard text := p_scope->>'shard_id';
begin
  perform private.coinops_coordinator_assert_principal(
    case pg_catalog.current_setting('role',true)
      when 'service_role' then 'service_role' else 'coinops_coordinator_writer' end,v_tenant,v_shard);
  select a.* into v_authority from coinops.live_coordinator_authorities a
    where a.trading_engine_id=v_engine and a.tenant_id=v_tenant and a.shard_id=v_shard;
  if found then return private.coinops_coordinator_payload(v_authority)||pg_catalog.jsonb_build_object(
    'source',v_authority.assigned_source); end if;
  -- Wrong scope is not an absent assignment and must never enable legacy.
  if exists(select 1 from coinops.live_coordinator_authorities where trading_engine_id=v_engine)
    then raise exception 'COINOPS_COORDINATOR_SCOPE_DENIED'; end if;
  return null;
end;
$$;

create function private.coinops_coordinator_bulk_queue_call()
returns boolean language sql stable set search_path='' as $$
  select coalesce(pg_catalog.current_setting('role',true)='service_role'
    and pg_catalog.current_setting('request.method',true)='POST'
    and pg_catalog.current_setting('request.path',true) in
      ('/rpc/admit_strategy_bulk_next','/rest/v1/rpc/admit_strategy_bulk_next'),false);
$$;

-- Protect the write at the database transaction boundary, including existing
-- security-definer RPCs and direct canonical DML. An early remote ASSERT is
-- insufficient because the authority could change before the mutation.
create function private.coinops_coordinator_guard_write()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  v_row record;
  v_mode text := tg_argv[0];
  v_engine uuid;
  v_old_engine uuid;
  v_target_run uuid;
  v_target_tenant uuid;
  v_authority coinops.live_coordinator_authorities%rowtype;
  v_run coinops.robot_v1_live_runs%rowtype;
  v_headers jsonb;
  v_scope jsonb;
  v_before jsonb;
  v_after jsonb;
  v_successor boolean:=false;
begin
  if tg_op='DELETE' then v_row:=old; else v_row:=new; end if;
  if v_mode='ENGINE_SELF' then v_engine:=v_row.id; else v_engine:=v_row.trading_engine_id; end if;
  if tg_op='UPDATE' then
    if v_mode='ENGINE_SELF' then v_old_engine:=old.id; else v_old_engine:=old.trading_engine_id; end if;
    if v_old_engine is distinct from v_engine then
      perform pg_catalog.pg_advisory_xact_lock_shared(
        pg_catalog.hashtextextended('coinops-live-coordinator:'||x.engine::text,0))
        from (select distinct e.engine from (values (v_old_engine),(v_engine)) e(engine)
          where e.engine is not null order by e.engine) x;
      if exists(select 1 from coinops.live_coordinator_authorities a where a.trading_engine_id in (v_old_engine,v_engine))
        then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    end if;
  end if;
  if v_mode in ('DECISION','ENV_TENANT') then
    if v_row.environment<>'REAL' then
      if tg_op<>'UPDATE' then
        if tg_op='DELETE' then return old; else return new; end if;
      elsif old.environment<>'REAL' then return new;
      end if;
    end if;
  end if;
  if v_mode='RUN' then
    v_target_run:=v_row.id;
    v_target_tenant:=v_row.tenant_id;
    if tg_op='UPDATE' and pg_catalog.current_setting('coinops.coordinator_lease_write',true)=v_target_run::text
      then return new; end if;
  elsif v_mode='RUN_CHILD' then
    v_target_run:=v_row.run_id;
    v_target_tenant:=v_row.tenant_id;
  elsif v_mode='DECISION' then
    v_target_run:=v_row.cycle_id;
    v_target_tenant:=v_row.tenant_id;
  elsif v_mode in ('ENGINE_TENANT','ENV_TENANT','FILL') then
    v_target_tenant:=v_row.tenant_id;
  end if;

  if v_engine is null then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  perform pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('coinops-live-coordinator:'||v_engine::text,0));
  select * into v_authority from coinops.live_coordinator_authorities a
    where a.trading_engine_id=v_engine for share;
  if not found then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  if tg_op='UPDATE' then
    if v_mode='ENGINE_SELF' then
      if old.id is distinct from new.id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif old.trading_engine_id is distinct from new.trading_engine_id then
      raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID';
    end if;
    if v_mode in ('RUN','RUN_CHILD','DECISION','ENGINE_TENANT','ENV_TENANT','FILL') then
      if old.tenant_id is distinct from new.tenant_id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    end if;
    if v_mode='RUN' then
      if (old.id,old.lease_owner,old.lease_until) is distinct from (new.id,new.lease_owner,new.lease_until)
        then raise exception 'COINOPS_COORDINATOR_LEASE_WRITE_DENIED' using errcode='42501'; end if;
    elsif v_mode='RUN_CHILD' then
      if old.run_id is distinct from new.run_id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif v_mode='DECISION' then
      if old.cycle_id is distinct from new.cycle_id or old.environment is distinct from new.environment
        then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif v_mode='ENV_TENANT' then
      if old.environment is distinct from new.environment then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    elsif v_mode='FILL' then
      if old.order_id is distinct from new.order_id then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
    end if;
  end if;

  -- The authenticated operator must still be able to close an engine's BUY
  -- gates before waiting on the current owner or an unavailable executor.
  -- The only bypass is monotone; reopening still requires ACTIVE authority.
  if pg_catalog.current_setting('role',true)='service_role' and tg_op='UPDATE'
    and tg_table_name in ('trading_engines','robot_v1_live_preparations') then
    v_before := pg_catalog.to_jsonb(old);
    v_after := pg_catalog.to_jsonb(new);
    if v_after->'kill_switch'='true'::jsonb and v_before->'kill_switch' in ('true'::jsonb,'false'::jsonb)
      and v_before-array['kill_switch','updated_at']=v_after-array['kill_switch','updated_at'] then
      if v_before->'kill_switch'='true'::jsonb then return old; end if;
      return new;
    end if;
    if tg_table_name='trading_engines' and private.coinops_coordinator_bulk_queue_call()
      and v_before->'strategy_config_pending'='false'::jsonb and v_after->'strategy_config_pending'='true'::jsonb
      and v_before-array['strategy_config_pending','updated_at']=v_after-array['strategy_config_pending','updated_at']
      and exists(select 1 from coinops.strategy_bulk_engine_updates u
        join coinops.strategy_bulk_batches b on b.id=u.batch_id
        where u.trading_engine_id=v_engine and u.tenant_id=v_authority.tenant_id and u.status='PENDING'
          and b.status in ('PENDING','APPLYING')) then
      return new;
    end if;
  end if;

  -- The canonical multi-engine admission RPC only queues an exact PENDING
  -- proposal; it cannot apply one. Each engine's lease still guards application.
  if tg_op='INSERT' and tg_table_name='strategy_bulk_engine_updates'
    and private.coinops_coordinator_bulk_queue_call() then
    if v_row.status='PENDING' and v_row.error_code is null and v_row.applied_at is null
      and exists(
        select 1 from coinops.strategy_bulk_batches b
        join coinops.robot_v1_live_runs r on r.id=v_target_run and r.trading_engine_id=v_engine and r.status='ACTIVE'
        cross join lateral pg_catalog.jsonb_array_elements(b.request_payload->'engines') with ordinality q(item,ordinal)
        where b.id=v_row.batch_id and b.status in ('PENDING','APPLYING')
          and (b.product_id,b.tenant_id,b.user_id,b.operator_id,b.created_by) is not distinct from
            (r.product_id,r.tenant_id,r.user_id,r.operator_id,r.user_id)
          and (v_row.product_id,v_row.tenant_id,v_row.user_id,v_row.operator_id,v_row.exchange_account_id,
            v_row.symbol,v_row.quote_asset) is not distinct from
            (r.product_id,r.tenant_id,r.user_id,r.operator_id,r.exchange_account_id,r.symbol,r.quote_asset)
          and v_target_tenant=v_authority.tenant_id
          and q.ordinal>b.admission_cursor and q.ordinal<=b.admission_cursor+25
          and q.item->>'engine_id'=v_engine::text and q.item->>'expected_run_id'=v_target_run::text
          and q.item->>'expected_profile_id'=v_row.profile_id::text
          and (q.item->>'expected_version')::integer=v_row.strategy_version_before
          and v_row.strategy_version_after=v_row.strategy_version_before+1
          and v_row.parameter_key=coalesce(b.request_payload#>>'{scope,parameterKey}',b.request_payload#>>'{scope,parameter}')
          and coalesce(b.request_payload#>>'{scope,applyPolicy}',v_row.apply_policy)=v_row.apply_policy
          and v_row.old_values=pg_catalog.jsonb_build_object(v_row.parameter_key,
            coalesce(q.item->>'expected_value',q.item->>'expected_post_ath_spacing_rate')::numeric)
          and v_row.new_values=pg_catalog.jsonb_build_object(v_row.parameter_key,
            coalesce(q.item->>'new_value',q.item->>'new_post_ath_spacing_rate')::numeric)
      ) then return new; end if;
    raise exception 'COINOPS_COORDINATOR_BULK_QUEUE_SCOPE_DENIED' using errcode='42501';
  end if;

  if v_mode='FILL' then
    select o.run_id into v_target_run from coinops.robot_v1_live_orders o
      where o.id=v_row.order_id and o.tenant_id=v_target_tenant and o.trading_engine_id=v_engine;
    if not found then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
  end if;
  select * into v_run from coinops.robot_v1_live_runs r where r.id=v_authority.run_id;
  v_headers := coalesce(nullif(pg_catalog.current_setting('request.headers',true),''),'{}')::jsonb;
  v_scope := (v_headers->>'x-coinops-coordinator-authority')::jsonb;
  if not found or v_authority.state not in ('ACTIVE','DRAINING') or v_authority.barrier_acked_at is null
    or not private.coinops_coordinator_matches(v_authority,v_run,v_scope,v_headers->>'x-coinops-coordinator-handle',
      pg_catalog.clock_timestamp())
    or (v_mode in ('RUN','RUN_CHILD','DECISION','ENGINE_TENANT','ENV_TENANT','FILL') and v_target_tenant is distinct from v_authority.tenant_id)
    then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501'; end if;
  perform private.coinops_coordinator_assert_principal(
    case when v_authority.control or v_authority.assigned_source='VERCEL' then 'service_role'
      else 'coinops_coordinator_writer' end,
    v_authority.tenant_id,v_authority.shard_id);
  if v_mode='BUDGET' then
    if v_row.executor_shard_id is distinct from v_authority.shard_id
      then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
  elsif v_target_run is not null and v_target_run is distinct from v_authority.run_id then
    -- The canonical cycle rollover may seed a successor within the same
    -- transaction. It is not authority to write orders on the successor.
    if tg_op='INSERT' and v_mode='RUN' then
      v_successor := v_run.status='COMPLETED' and v_row.previous_run_id=v_run.id
        and (v_row.product_id,v_row.operator_id,v_row.exchange_account_id,v_row.symbol,v_row.quote_asset)
          is not distinct from (v_run.product_id,v_run.operator_id,v_run.exchange_account_id,v_run.symbol,v_run.quote_asset)
        and v_row.status='ACTIVE' and v_row.lease_owner is null and v_row.lease_until is null
        and not exists(select 1 from coinops.robot_v1_live_runs r
          where r.previous_run_id=v_run.id);
    elsif tg_op='INSERT' and tg_table_name in ('robot_v1_live_slots','robot_v1_live_events') then
      v_successor := v_run.status='COMPLETED' and exists(select 1 from coinops.robot_v1_live_runs r
        where r.id=v_target_run and r.previous_run_id=v_run.id and r.tenant_id=v_authority.tenant_id
          and r.trading_engine_id=v_engine and r.xmin=pg_catalog.pg_current_xact_id()::xid);
    end if;
    if v_successor is not true then raise exception 'COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID'; end if;
  end if;
  if tg_op='DELETE' then return old; else return new; end if;
end;
$$;

-- Native only, through POST with a STABLE (read-only) function. p_scope is the
-- seven-field native registry scope. A separate opaque handle resolves the
-- owner and generation; caller metadata cannot select a different one.
create function coinops.read_live_coordinator_authority(p_scope jsonb,p_handle text,p_phase text default 'ACTIVE')
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  v_run coinops.robot_v1_live_runs%rowtype;
  v_authority coinops.live_coordinator_authorities%rowtype;
begin
  if pg_catalog.current_setting('role',true) is distinct from 'coinops_executor_fence'
    or pg_catalog.current_setting('request.method',true) is distinct from 'POST' then
    raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501';
  end if;
  if p_phase is null or p_phase not in ('PREPARING','ACTIVE') or p_scope->>'environment' is distinct from 'REAL'
    then return null; end if;
  select a.* into v_authority from coinops.live_coordinator_authorities a
    join coinops.executor_shards s on s.id=a.shard_id and s.enabled
    where a.trading_engine_id=(p_scope->>'trading_engine_id')::uuid
      and a.shard_id=p_scope->>'executor_shard_id' and a.state=p_phase;
  if not found then return null; end if;
  perform private.coinops_coordinator_assert_principal('coinops_executor_fence',v_authority.tenant_id,v_authority.shard_id);
  select * into v_run from coinops.robot_v1_live_runs r
    where r.id=v_authority.run_id and r.status in ('ACTIVE','PAUSED');
  if not found or (p_scope->>'operator_id',p_scope->>'exchange_account_id',p_scope->>'symbol',p_scope->>'quote_asset')
    is distinct from (v_run.operator_id::text,v_run.exchange_account_id::text,v_run.symbol,v_run.quote_asset)
    or not private.coinops_coordinator_matches(v_authority,v_run,private.coinops_coordinator_payload(v_authority),
      p_handle,pg_catalog.clock_timestamp())
    then return null; end if;
  return private.coinops_coordinator_payload(v_authority)||pg_catalog.jsonb_build_object(
    'phase',case p_phase when 'PREPARING' then 'BARRIER_PENDING' else 'ACTIVE' end,
    'product_id',v_run.product_id,'operator_id',v_run.operator_id,'exchange_account_id',v_run.exchange_account_id,
    'symbol',v_run.symbol,'quote_asset',v_run.quote_asset,'environment','REAL','observed_at',pg_catalog.clock_timestamp());
end;
$$;

-- Lock order matches canonical SQL: run first, authority second. No action
-- releases or refreshes a successor lease on behalf of an expired handle.
create function coinops.live_coordinator_authority(
  p_action text,p_scope jsonb,p_outcome text default null,p_reconciled boolean default false,p_handle text default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_now timestamptz;
  v_until timestamptz;
  v_run coinops.robot_v1_live_runs%rowtype;
  v_authority coinops.live_coordinator_authorities%rowtype;
  v_tenant uuid := (p_scope->>'tenant_id')::uuid;
  v_engine uuid := (p_scope->>'trading_engine_id')::uuid;
  v_owner uuid := (p_scope->>'owner_id')::uuid;
  v_shard text := p_scope->>'shard_id';
  v_source text := p_scope->>'source';
  v_control boolean := coalesce(p_scope->'control'='true'::jsonb,false);
  v_new_handle text;
begin
  if p_action='NATIVE_ACK' then
    perform private.coinops_coordinator_assert_principal('coinops_executor_fence',v_tenant,v_shard);
  else
    perform private.coinops_coordinator_assert_principal(
      case v_source when 'VERCEL' then 'service_role' when 'NODE_COORDINATOR' then 'coinops_coordinator_writer' end,
      v_tenant,v_shard);
  end if;
  if v_owner is null or p_action is null or p_action not in ('ACQUIRE','NATIVE_ACK','RENEW','RELEASE','ASSERT')
    or (p_scope ? 'control' and pg_catalog.jsonb_typeof(p_scope->'control')<>'boolean')
    or (v_control and v_source is distinct from 'VERCEL')
    or (p_action<>'RELEASE' and (p_outcome is not null or p_reconciled))
    or (p_outcome is not null and p_outcome !~ '^COINOPS_[A-Z0-9_]{1,150}$')
    then raise exception 'COINOPS_COORDINATOR_ACTION_INVALID'; end if;
  if p_action='ASSERT' then
    -- Informational preflight only. SQL trigger and native fence still assert
    -- and serialize at their own write boundaries.
    select a.* into v_authority from coinops.live_coordinator_authorities a
      join coinops.executor_shards s on s.id=a.shard_id and s.enabled
      where a.trading_engine_id=v_engine and a.tenant_id=v_tenant and a.shard_id=v_shard
        and a.state in ('ACTIVE','DRAINING') and a.barrier_acked_at is not null;
    select r.* into v_run from coinops.robot_v1_live_runs r where r.id=v_authority.run_id;
    if not private.coinops_coordinator_matches(v_authority,v_run,p_scope,p_handle,pg_catalog.clock_timestamp())
      then raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501'; end if;
    return private.coinops_coordinator_payload(v_authority);
  end if;
  select r.* into v_run from coinops.robot_v1_live_runs r
    where r.id=(p_scope->>'run_id')::uuid and r.tenant_id=v_tenant and r.trading_engine_id=v_engine for update;
  if not found then
    if p_action='ACQUIRE' then return null; end if;
    raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';
  end if;
  select a.* into v_authority from coinops.live_coordinator_authorities a
    where a.trading_engine_id=v_engine and a.tenant_id=v_tenant and a.shard_id=v_shard
      and (v_control or a.assigned_source=v_source)
      and exists(select 1 from coinops.executor_shards s where s.id=v_shard and s.enabled)
    for update;
  if not found then
    if p_action='ACQUIRE' then return null; end if;
    raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';
  end if;
  v_now := pg_catalog.clock_timestamp();
  if p_action='ACQUIRE' then
    if v_authority.state='DRAINING' or v_run.status not in ('ACTIVE','PAUSED') then return null; end if;
    if v_authority.state in ('PREPARING','ACTIVE')
      and private.coinops_coordinator_matches(v_authority,v_run,p_scope,p_handle,v_now) then
      return private.coinops_coordinator_payload(v_authority);
    end if;
    if p_handle is not null or p_scope ? 'generation' or v_authority.expires_at>v_now or v_run.lease_until>v_now
      or v_authority.generation>=9007199254740991 then return null; end if;
    v_until:=v_now+interval '3 minutes';
    v_new_handle:=pg_catalog.encode(extensions.gen_random_bytes(32),'hex');
    update coinops.live_coordinator_authorities
      set state='PREPARING',generation=generation+1,run_id=v_run.id,owner_id=v_owner,
        control=v_control,handle_sha256=pg_catalog.sha256(pg_catalog.decode(v_new_handle,'hex')),
        expires_at=v_until,barrier_acked_at=null,updated_at=v_now
      where trading_engine_id=v_engine returning * into v_authority;
    perform pg_catalog.set_config('coinops.coordinator_lease_write',v_run.id::text,true);
    update coinops.robot_v1_live_runs set lease_owner=v_owner,lease_until=v_until
      where id=v_run.id;
    perform pg_catalog.set_config('coinops.coordinator_lease_write','',true);
    return private.coinops_coordinator_payload(v_authority)||pg_catalog.jsonb_build_object('handle',v_new_handle);
  elsif not private.coinops_coordinator_matches(v_authority,v_run,p_scope,p_handle,v_now) then
    raise exception 'COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST' using errcode='42501';
  elsif p_action='NATIVE_ACK' then
    if v_authority.state='ACTIVE' then return private.coinops_coordinator_payload(v_authority); end if;
    if v_authority.state<>'PREPARING' or v_run.status not in ('ACTIVE','PAUSED') then return null; end if;
    update coinops.live_coordinator_authorities set state='ACTIVE',barrier_acked_at=v_now,updated_at=v_now
      where trading_engine_id=v_engine returning * into v_authority;
  elsif p_action='RENEW' then
    if v_authority.state<>'ACTIVE' or v_run.status not in ('ACTIVE','PAUSED') then return null; end if;
    v_until:=greatest(v_authority.expires_at,v_now+interval '3 minutes');
    update coinops.live_coordinator_authorities set expires_at=v_until,updated_at=v_now
      where trading_engine_id=v_engine returning * into v_authority;
    perform pg_catalog.set_config('coinops.coordinator_lease_write',v_run.id::text,true);
    update coinops.robot_v1_live_runs set lease_until=v_until where id=v_run.id;
    perform pg_catalog.set_config('coinops.coordinator_lease_write','',true);
  elsif p_action='RELEASE' then
    if p_reconciled and v_authority.barrier_acked_at is null then return null; end if;
    perform pg_catalog.set_config('coinops.coordinator_lease_write',v_run.id::text,true);
    update coinops.robot_v1_live_runs set lease_owner=null,lease_until=null,
      last_error=case when v_authority.barrier_acked_at is not null then p_outcome else last_error end,
      last_reconciled_at=case when p_reconciled then v_now else last_reconciled_at end,
      reconciliation_checkpoint=case when p_reconciled then null else reconciliation_checkpoint end
      where id=v_run.id;
    perform pg_catalog.set_config('coinops.coordinator_lease_write','',true);
    update coinops.live_coordinator_authorities
      set state=case when state='DRAINING' then 'DRAINING' else 'IDLE' end,
        run_id=null,owner_id=null,control=false,handle_sha256=null,expires_at=null,barrier_acked_at=null,updated_at=v_now
      where trading_engine_id=v_engine returning * into v_authority;
  end if;
  return private.coinops_coordinator_payload(v_authority);
end;
$$;

do $triggers$
declare guarded record;
begin
  for guarded in select * from (values
    ('trading_engines','ENGINE_SELF'),
    ('robot_v1_live_runs','RUN'),
    ('robot_v1_live_slots','RUN_CHILD'),
    ('robot_v1_live_orders','RUN_CHILD'),
    ('robot_v1_live_fills','FILL'),
    ('robot_v1_live_events','RUN_CHILD'),
    ('robot_v1_live_preparations','ENGINE_TENANT'),
    ('robot_v1_live_slot_accounts','ENGINE_TENANT'),
    ('robot_v1_monthly_slot_gains','ENV_TENANT'),
    ('robot_v1_ath_profiles','ENV_TENANT'),
    ('robot_v1_ath_events','DECISION'),
    ('robot_v1_strategy_decisions','DECISION'),
    ('strategy_bulk_engine_updates','RUN_CHILD'),
    ('account_order_budget_reservations','BUDGET')
  ) as surfaces(table_name,mode) loop
    execute pg_catalog.format(
      'create trigger ab_coinops_coordinator_write before insert or update or delete on coinops.%I for each row execute function private.coinops_coordinator_guard_write(%L)',
      guarded.table_name,guarded.mode);
  end loop;
end;
$triggers$;

revoke all on function private.coinops_coordinator_assert_principal(text,uuid,text),
  private.coinops_coordinator_payload(coinops.live_coordinator_authorities),
  private.coinops_coordinator_matches(coinops.live_coordinator_authorities,coinops.robot_v1_live_runs,jsonb,text,timestamptz),
  private.coinops_coordinator_assert_enrollment(coinops.robot_v1_live_runs,jsonb,timestamptz),
  private.coinops_coordinator_bulk_queue_call(),
  private.coinops_coordinator_guard_write()
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
revoke all on function coinops.control_live_coordinator_assignment(text,jsonb,text,bigint),
  coinops.read_live_coordinator_assignment(jsonb),coinops.read_live_coordinator_authority(jsonb,text,text),
  coinops.live_coordinator_authority(text,jsonb,text,boolean,text)
  from public,anon,authenticated,service_role,coinops_coordinator_writer,coinops_executor_fence;
grant execute on function coinops.control_live_coordinator_assignment(text,jsonb,text,bigint) to service_role;
grant execute on function coinops.read_live_coordinator_assignment(jsonb) to service_role,coinops_coordinator_writer;
grant execute on function coinops.read_live_coordinator_authority(jsonb,text,text) to coinops_executor_fence;
grant execute on function coinops.live_coordinator_authority(text,jsonb,text,boolean,text)
  to service_role,coinops_coordinator_writer,coinops_executor_fence;

notify pgrst,'reload schema';
commit;
