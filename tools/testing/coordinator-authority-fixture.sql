-- Isolated PostgreSQL only, with freshly created roles and a tiny schema.
create schema coinops;
create schema private;
create schema auth;
create schema extensions;
create extension pgcrypto with schema extensions;
create role anon;
create role authenticated;
create role service_role bypassrls;
create role authenticator noinherit;
grant usage on schema coinops to anon, authenticated, service_role;

create table auth.sessions(id uuid primary key,user_id uuid not null,not_after timestamptz);
-- Independent authority fixture. The restricted-access migration tests its
-- real machine principal checker separately.
create function private.assert_live_coordinator_auth_principal(p_role text,p_tenant uuid,p_shard text)
returns void language plpgsql stable set search_path='' as $$
declare
  claims jsonb := coalesce(nullif(pg_catalog.current_setting('request.jwt.claims',true),''),'{}')::jsonb;
begin
  if claims->>'role' is distinct from p_role
    or claims#>>'{app_metadata,coinops_machine,tenant_id}' is distinct from p_tenant::text
    or claims#>>'{app_metadata,coinops_machine,shard_id}' is distinct from p_shard
    or not coalesce((claims->>'exp')::numeric>extract(epoch from pg_catalog.clock_timestamp()),false)
    or not exists(select 1 from auth.sessions where id=(claims->>'session_id')::uuid
      and user_id=(claims->>'sub')::uuid and (not_after is null or not_after>pg_catalog.clock_timestamp()))
    then raise exception 'COINOPS_COORDINATOR_PRINCIPAL_DENIED' using errcode='42501'; end if;
end;
$$;
create table coinops.executor_shards(id text primary key,enabled boolean not null default true);
create table coinops.trading_engines(
  id uuid primary key, executor_shard_id text not null references coinops.executor_shards(id), environment text not null,
  kill_switch boolean not null default false,strategy_config_pending boolean not null default false,
  hard_cap_quote numeric not null default 100,updated_at timestamptz not null default clock_timestamp(),
  operator_id uuid not null default '00000000-0000-4000-8000-000000000003',
  exchange_account_id uuid not null default '00000000-0000-4000-8000-000000000004',
  symbol text not null default 'SOLBRL',quote_asset text not null default 'BRL',slot_count int not null default 2,
  status text not null default 'ACTIVE',order_owner_prefix text not null default 'C2-fixture-'
);
create table coinops.robot_v1_live_runs(
  id uuid primary key,tenant_id uuid not null,trading_engine_id uuid not null,status text not null,
  lease_owner uuid,lease_until timestamptz,last_error text,last_reconciled_at timestamptz,reconciliation_checkpoint jsonb,
  previous_run_id uuid unique,product_id uuid,operator_id uuid,exchange_account_id uuid,symbol text,quote_asset text not null default 'BRL',
  user_id uuid not null default '00000000-0000-4000-8000-000000000005',slot_count int not null default 2
);
create table coinops.robot_v1_live_orders(id uuid primary key,trading_engine_id uuid,tenant_id uuid,run_id uuid,status text,
  slot_id uuid,slot_number int,operation_sequence int not null default 1,side text,purpose text,
  client_order_id text,exchange_order_id text,requested_quantity numeric,price numeric,
  executed_quantity numeric not null default 0,fee_base numeric not null default 0,
  trades_reconciled boolean not null default false,submission_guarded_at timestamptz,
  operator_id uuid not null default '00000000-0000-4000-8000-000000000003',
  exchange_account_id uuid not null default '00000000-0000-4000-8000-000000000004',
  product_id uuid not null default '00000000-0000-4000-8000-000000000002',
  user_id uuid not null default '00000000-0000-4000-8000-000000000005',quote_asset text not null default 'BRL');
create table coinops.robot_v1_live_slots(trading_engine_id uuid,tenant_id uuid,run_id uuid,ordinal integer,
  id uuid not null default gen_random_uuid(),slot_number int,operation_sequence int not null default 1,
  entry_state text not null default 'PLANNED',position_quantity numeric not null default 0,
  operator_id uuid not null default '00000000-0000-4000-8000-000000000003',
  exchange_account_id uuid not null default '00000000-0000-4000-8000-000000000004',
  product_id uuid not null default '00000000-0000-4000-8000-000000000002',
  user_id uuid not null default '00000000-0000-4000-8000-000000000005',quote_asset text not null default 'BRL');
create table coinops.robot_v1_live_fills(trading_engine_id uuid,tenant_id uuid,order_id uuid);
create table coinops.robot_v1_live_events(trading_engine_id uuid,tenant_id uuid,run_id uuid,
  event_type text,observed_at timestamptz not null default clock_timestamp());
create table coinops.robot_v1_live_preparations(trading_engine_id uuid,tenant_id uuid,kill_switch boolean not null default false);
create table coinops.robot_v1_live_slot_accounts(trading_engine_id uuid,tenant_id uuid,slot_number int,
  operator_id uuid not null default '00000000-0000-4000-8000-000000000003',
  exchange_account_id uuid not null default '00000000-0000-4000-8000-000000000004',
  product_id uuid not null default '00000000-0000-4000-8000-000000000002',
  user_id uuid not null default '00000000-0000-4000-8000-000000000005',quote_asset text not null default 'BRL');
create table coinops.robot_v1_monthly_slot_gains(trading_engine_id uuid,tenant_id uuid,environment text);
create table coinops.robot_v1_ath_profiles(trading_engine_id uuid,tenant_id uuid,environment text);
create table coinops.robot_v1_ath_events(trading_engine_id uuid,tenant_id uuid,cycle_id uuid,environment text);
create table coinops.robot_v1_strategy_decisions(trading_engine_id uuid,tenant_id uuid,cycle_id uuid,environment text,
  action_type text,result text);
create table coinops.strategy_bulk_batches(id uuid primary key,product_id uuid,tenant_id uuid,user_id uuid,operator_id uuid,
  created_by uuid,request_payload jsonb,status text not null default 'PENDING',admission_cursor int not null default 0);
create table coinops.strategy_bulk_engine_updates(trading_engine_id uuid,tenant_id uuid,run_id uuid,batch_id uuid,
  product_id uuid,user_id uuid,operator_id uuid,exchange_account_id uuid,symbol text,quote_asset text,
  profile_id uuid,strategy_version_before int,strategy_version_after int,parameter_key text,apply_policy text,
  old_values jsonb,new_values jsonb,error_code text,applied_at timestamptz,status text not null default 'PENDING',
  unique(batch_id,trading_engine_id));
create table coinops.account_order_budget_reservations(trading_engine_id uuid,executor_shard_id text,acknowledged_at timestamptz);
create table coinops.robot_v1_live_alerts(trading_engine_id uuid,severity text,resolved_at timestamptz);
grant select,insert,update,delete on all tables in schema coinops to service_role;

-- Match the ordering relevant to the real aa_coinops_engine_context trigger.
create function private.fixture_bind_slot_engine() returns trigger language plpgsql set search_path='' as $$
begin
  if new.trading_engine_id is null then
    select r.trading_engine_id into strict new.trading_engine_id from coinops.robot_v1_live_runs r where r.id=new.run_id;
  end if;
  return new;
end;
$$;
create trigger aa_coinops_engine_context before insert on coinops.robot_v1_live_slots
  for each row execute function private.fixture_bind_slot_engine();

insert into coinops.executor_shards(id) values ('executor-01'),('executor-02');
insert into coinops.trading_engines values
  ('00000000-0000-4000-8000-000000000012','executor-01','REAL'),
  ('00000000-0000-4000-8000-000000000022','executor-02','REAL');
insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,product_id,operator_id,exchange_account_id,symbol) values
  ('00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000012','ACTIVE',
   '00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000004','SOLBRL'),
  ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000022','ACTIVE',
   '00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000004','BTCBRL');
insert into coinops.robot_v1_live_slots(trading_engine_id,tenant_id,run_id,id,slot_number,entry_state,position_quantity)
select trading_engine_id,tenant_id,id,'00000000-0000-4000-8000-000000000014'::uuid,1,'OPEN',0.003997
from coinops.robot_v1_live_runs where symbol='SOLBRL'
union all
select trading_engine_id,tenant_id,id,'00000000-0000-4000-8000-000000000015',2,'ARMED',0
from coinops.robot_v1_live_runs where symbol='SOLBRL';
insert into coinops.robot_v1_live_slot_accounts(trading_engine_id,tenant_id,slot_number)
select trading_engine_id,tenant_id,slot_number from coinops.robot_v1_live_slots;
insert into coinops.robot_v1_live_orders(id,trading_engine_id,tenant_id,run_id,status,slot_id,slot_number,side,purpose,
  client_order_id,exchange_order_id,requested_quantity,price,executed_quantity,fee_base,trades_reconciled)
select o.order_id::uuid,s.trading_engine_id,s.tenant_id,s.run_id,o.status,s.id,s.slot_number,o.side,o.purpose,
  'C2-fixture-'||o.exchange_id,o.exchange_id,o.requested_quantity,o.price,o.exec,o.fee,o.reconciled
from coinops.robot_v1_live_slots s
join (values
  ('00000000-0000-4000-8000-000000000013',2,'NEW','BUY','ENTRY','131',.003,310,0,0,false),
  ('00000000-0000-4000-8000-000000000016',1,'FILLED','BUY','ENTRY','161',.004,320,.004,.000003,true),
  ('00000000-0000-4000-8000-000000000017',1,'NEW','SELL','TP','171',.003,335,0,0,false)
) o(order_id,slot_number,status,side,purpose,exchange_id,requested_quantity,price,exec,fee,reconciled) using(slot_number);
insert into coinops.robot_v1_live_orders(id,trading_engine_id,tenant_id,run_id,status)
select '00000000-0000-4000-8000-000000000023',trading_engine_id,tenant_id,id,'NEW'
from coinops.robot_v1_live_runs where symbol='BTCBRL';
insert into coinops.robot_v1_live_events(trading_engine_id,tenant_id,run_id,event_type)
select trading_engine_id,tenant_id,id,'RECONCILED' from coinops.robot_v1_live_runs;
update coinops.robot_v1_live_runs set last_reconciled_at=clock_timestamp();
insert into coinops.robot_v1_live_preparations(trading_engine_id,tenant_id)
values ('00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000001');
insert into auth.sessions(id,user_id) values
  ('00000000-0000-4000-8000-000000000041','00000000-0000-4000-8000-000000000040'),
  ('00000000-0000-4000-8000-000000000045','00000000-0000-4000-8000-000000000044');
