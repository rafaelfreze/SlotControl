-- Explicit one-time approval for the two Thyely BRL cycles.
-- Reuse existing lease, snapshot, commit and audit. No exchange I/O here.
begin;
set local lock_timeout='3s';
set local statement_timeout='30s';

do $baseline$
begin
  if (select md5(btrim(replace(prosrc,E'\r\n',E'\n'),E'\n\r \t')) from pg_catalog.pg_proc
      where oid='coinops.prepare_engine_handoff(uuid,uuid,text)'::regprocedure)
      is distinct from '0217cd606c7866e14dfff9a97c5a9410' then
    raise exception 'COINOPS_HANDOFF_BASELINE_CHANGED';
  end if;
end $baseline$;

create or replace function coinops.prepare_engine_handoff(p_request uuid,p_engine uuid,p_kind text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare e coinops.trading_engines%rowtype; r coinops.robot_v1_live_runs%rowtype;
  h coinops.engine_handoffs%rowtype; snap jsonb; target text; thyely_brl boolean:=false;
begin
  if coalesce(nullif(current_setting('request.jwt.claim.role',true),''),auth.jwt()->>'role','')<>'service_role'
    or p_request is null then raise exception 'COINOPS_HANDOFF_SCOPE_DENIED'; end if;
  select * into h from coinops.engine_handoffs where id=p_request for update;
  if found then
    if h.trading_engine_id<>p_engine or h.kind<>p_kind then raise exception 'COINOPS_HANDOFF_REQUEST_COLLISION'; end if;
    return to_jsonb(h);
  end if;
  select * into strict e from coinops.trading_engines where id=p_engine for update;
  -- Explicitly approved identities; not automatic fleet rebalancing/offboarding.
  if e.operator_id<>'d508bb3e-5a1d-4579-bd7a-de171c118d25' or e.environment<>'REAL'
    or e.status<>'ACTIVE' or e.strategy_config_pending or e.slot_count<>25 or e.legacy_compatible then
    raise exception 'COINOPS_HANDOFF_SCOPE_DENIED'; end if;
  if p_kind='CLIENT_MANAGED' and e.executor_shard_id='executor-02'
    and (e.id='b08b6f73-6fc2-485d-a949-5f77ce651c17' and e.exchange_account_id='c1a0e4d2-8c8f-421d-8fb4-5ddd26e606c3'
      or e.id='755cf77f-a517-4c84-ac4b-6ee041ed1123' and e.exchange_account_id='ffd5dceb-5cce-4504-921b-6ec0f9a37df1') then target:=null;
  elsif p_kind='CLIENT_MANAGED' and e.executor_shard_id='executor-01'
    and e.exchange_account_id='5580c011-6ff1-44bd-b568-85932b424ceb' and e.quote_asset='BRL'
    and ((e.id='785ae434-9a8a-4a1d-9418-1d43bd8fa11a' and e.symbol='BTCBRL')
      or (e.id='fa551904-15da-4e17-8259-b0a76e206fac' and e.symbol='SOLBRL')) then
    thyely_brl:=true;
    target:=null;
  elsif p_kind='SHARD_MIGRATION' and e.executor_shard_id='executor-03'
    and e.exchange_account_id='95c95966-b92e-4e22-ac03-32a3f1d0bc1b'
    and e.id in('8464c3b3-62ac-4a52-b2f1-c4bf4bd6ed36','b4d30a96-71a3-4e44-a633-13bc419be7e1') then target:='executor-02';
  else raise exception 'COINOPS_HANDOFF_SCOPE_DENIED'; end if;
  select * into strict r from coinops.robot_v1_live_runs where trading_engine_id=e.id and status in('ACTIVE','PAUSED') for update;
  if r.operator_id<>e.operator_id or r.exchange_account_id<>e.exchange_account_id
    or r.last_error is not null or r.last_reconciled_at is null or r.last_reconciled_at<now()-interval '150 seconds'
    or r.lease_until>=now() or (p_kind='CLIENT_MANAGED' and (not coalesce(e.kill_switch,false) or (r.status<>'PAUSED' and not thyely_brl))) then
    raise exception 'COINOPS_HANDOFF_BUSY_OR_UNSAFE'; end if;
  -- Thyely’s two exact BRL runs may already have both BUY gates closed
  -- while an earlier pause request waits for a lease. Neither can dispatch
  -- during the handoff, and the native writer must be fenced before commit.
  if thyely_brl and (
    (e.symbol='BTCBRL' and r.id<>'c9953b67-4482-46bd-8227-96d849e4043f')
    or (e.symbol='SOLBRL' and r.id<>'53d2c2ef-a37f-48ee-8aff-4b3843f73e27')
    or not exists(select 1 from coinops.robot_v1_live_preparations p
      where p.trading_engine_id=e.id and p.live_enabled and p.kill_switch)
    or not exists(select 1 from coinops.exchange_accounts a where a.id=e.exchange_account_id
      and a.operator_id=e.operator_id and a.status='ACTIVE' and not a.kill_switch)
    or exists(select 1 from coinops.robot_v1_strategy_decisions d where d.trading_engine_id=e.id
      and d.environment='REAL' and d.action_type='OPEN_ENTRY_MARKET' and d.result is distinct from 'COMPLETED')
  ) then raise exception 'COINOPS_HANDOFF_BUSY_OR_UNSAFE'; end if;
  if exists(select 1 from coinops.robot_v1_live_orders o where o.run_id=r.id
      and (o.status not in('NEW','FILLED','CANCELED','EXPIRED','REJECTED','EXPIRED_IN_MATCH')
        or o.executed_quantity>0 and not coalesce(o.trades_reconciled,false)
        or p_kind='CLIENT_MANAGED' and o.side='BUY' and o.status='NEW'))
    or exists(select 1 from coinops.robot_v1_live_alerts a where a.trading_engine_id=e.id
      and a.resolved_at is null and a.severity='CRITICAL')
    or exists(select 1 from coinops.strategy_bulk_engine_updates u where u.trading_engine_id=e.id
      and u.status in('PENDING','APPLYING','BLOCKED_SAFE'))
    or exists(select 1 from coinops.account_order_budget_reservations b where b.trading_engine_id=e.id and b.acknowledged_at is null)
    or exists(select 1 from coinops.robot_v1_strategy_decisions d where d.trading_engine_id=e.id and d.environment='REAL'
      and d.action_type in('OPEN_INITIAL_MARKET','CREATE_TP','ARM_NEXT_BUY','CANCEL_REPLACE_NEXT_BUY')
      and d.result is distinct from 'COMPLETED') then raise exception 'COINOPS_HANDOFF_UNSETTLED'; end if;
  snap:=private.coinops_handoff_snapshot(e.id);
  if jsonb_array_length(snap->'slots')<>e.slot_count or jsonb_array_length(snap->'accounts')<>e.slot_count
    or (select count(distinct (s->>'slot_number')::integer) from jsonb_array_elements(snap->'slots')s
      where (s->>'slot_number')::integer between 1 and e.slot_count)<>e.slot_count then raise exception 'COINOPS_HANDOFF_LEDGER_INCOMPLETE'; end if;
  update coinops.robot_v1_live_runs set lease_owner=p_request,lease_until=now()+interval '3 minutes' where id=r.id;
  insert into coinops.engine_handoffs(id,product_id,tenant_id,user_id,operator_id,exchange_account_id,trading_engine_id,
    quote_asset,environment,run_id,kind,source_shard_id,target_shard_id,phase,before_snapshot,before_sha256)
  values(p_request,r.product_id,r.tenant_id,r.user_id,e.operator_id,e.exchange_account_id,e.id,e.quote_asset,'REAL',r.id,
    p_kind,e.executor_shard_id,target,'PREPARED',snap,encode(sha256(convert_to(snap::text,'UTF8')),'hex')) returning * into h;
  return to_jsonb(h);
end $$;

revoke all on function coinops.prepare_engine_handoff(uuid,uuid,text) from public,anon,authenticated;
grant execute on function coinops.prepare_engine_handoff(uuid,uuid,text) to service_role;
commit;
