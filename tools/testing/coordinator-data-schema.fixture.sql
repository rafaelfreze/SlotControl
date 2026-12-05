-- Catalog names/types only, captured READ-ONLY from CoinOps. Synthetic local rows only.
create table coinops.robot_v1_strategy_decisions (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "environment" text,
  "asset" text,
  "decision_id" text,
  "strategy_version" text,
  "cycle_id" uuid,
  "slot_id" uuid,
  "operation_id" text,
  "operation_sequence" integer,
  "action_type" text,
  "target_price" numeric(28,12),
  "target_notional" numeric(28,12),
  "priority" integer,
  "reason" text,
  "expected_next_state" jsonb,
  "observed_next_state" jsonb,
  "created_at" timestamp with time zone default now(),
  "dispatched_at" timestamp with time zone,
  "exchange_ack_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "result" text,
  "error" text,
  "latency_ms" numeric,
  "root_cause" text,
  "resolved_by_version" text,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
 primary key("id")
);
alter table coinops.robot_v1_strategy_decisions enable row level security;
alter table coinops.robot_v1_strategy_decisions force row level security;
create table coinops.robot_v1_monthly_slot_gains (
  "environment" text,
  "source_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "asset" text,
  "slot_number" integer,
  "physical_slot_id" text,
  "credited_at" timestamp with time zone,
  "effective_gain_at" timestamp with time zone,
  "evidence_basis" text,
  "period_key" text,
  "timezone" text,
  "created_at" timestamp with time zone default now(),
  "gain_units" integer,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
 primary key("environment","source_id")
);
alter table coinops.robot_v1_monthly_slot_gains enable row level security;
alter table coinops.robot_v1_monthly_slot_gains force row level security;
create table coinops.fixture_gain_totals (
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "environment" text,
  "asset" text,
  "slot_number" integer,
  "physical_slot_id" text,
  "lifetime_gain_count" integer,
  "monthly_gain_count" integer,
  "period_key" text,
  "timezone" text,
  "market_gain_count" integer,
  "manual_gain_count" integer,
  "monthly_market_gain_count" integer,
  "monthly_manual_gain_count" integer,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text
);
alter table coinops.fixture_gain_totals enable row level security;
alter table coinops.fixture_gain_totals force row level security;
create view coinops.robot_v1_slot_gain_totals as select * from coinops.fixture_gain_totals;
create table coinops.robot_v1_ath_profiles (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "environment" text,
  "asset" text,
  "config_version" integer,
  "gain_rate" numeric(12,8),
  "normal_spacing_rate" numeric(12,8),
  "post_ath_spacing_rate" numeric(12,8),
  "next_gain_rate" numeric(12,8),
  "next_normal_spacing_rate" numeric(12,8),
  "next_post_ath_spacing_rate" numeric(12,8),
  "next_config_version" integer,
  "regime" text,
  "ath_price" numeric(24,8),
  "previous_ath" numeric(24,8),
  "ath_observed_at" timestamp with time zone,
  "ath_source" text,
  "ath_verified_at" timestamp with time zone,
  "ath_history_candle_count" integer,
  "ath_floor_reference" numeric(24,8),
  "ath_floor_source" text,
  "ath_floor_defined_at" timestamp with time zone,
  "transition_key" text,
  "transition_events" text[],
  "transition_observed_at" timestamp with time zone,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
 primary key("id")
);
alter table coinops.robot_v1_ath_profiles enable row level security;
alter table coinops.robot_v1_ath_profiles force row level security;
create table coinops.robot_v1_ath_events (
  "id" uuid default gen_random_uuid(),
  "profile_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "environment" text,
  "asset" text,
  "event_key" text,
  "event_type" text,
  "cycle_id" uuid,
  "details" jsonb,
  "observed_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
 primary key("id")
);
alter table coinops.robot_v1_ath_events enable row level security;
alter table coinops.robot_v1_ath_events force row level security;
create table coinops.robot_v1_live_preparations (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "asset" text,
  "symbol" text,
  "quote_asset" text,
  "slot_count" integer,
  "monthly_target" integer,
  "configured_live_capital_brl" numeric(20,8),
  "max_order_notional_brl" numeric(20,8),
  "max_total_exposure_brl" numeric(20,8),
  "compounding_enabled" boolean,
  "single_active_entry" boolean,
  "initial_market_enabled" boolean,
  "local_reentry_enabled" boolean,
  "kill_switch" boolean,
  "live_enabled" boolean,
  "config_version" integer,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "max_total_exposure_quote" numeric,
  "max_order_notional_quote" numeric,
  "configured_live_capital_quote" numeric,
  "slot_goal_policy" jsonb,
 primary key("id")
);
alter table coinops.robot_v1_live_preparations enable row level security;
alter table coinops.robot_v1_live_preparations force row level security;
create table coinops.robot_v1_live_slot_accounts (
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "asset" text,
  "slot_number" integer,
  "quote_asset" text,
  "balance_brl" numeric(20,8),
  "market_pnl_brl" numeric(20,8),
  "manual_gain_brl" numeric(20,8),
  "contribution_brl" numeric(20,8),
  "fees_brl" numeric(20,8),
  "gain_count" integer,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "dust_quantity" numeric(28,12),
  "dust_cost_brl" numeric(20,8),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "dust_cost_quote" numeric,
  "fees_quote" numeric,
  "contribution_quote" numeric,
  "manual_gain_quote" numeric,
  "market_pnl_quote" numeric,
  "balance_quote" numeric,
 primary key("trading_engine_id","slot_number")
);
alter table coinops.robot_v1_live_slot_accounts enable row level security;
alter table coinops.robot_v1_live_slot_accounts force row level security;
create table coinops.robot_v1_live_runs (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "asset" text,
  "symbol" text,
  "status" text,
  "anchor_price" numeric(24,8),
  "slot_notional_brl" numeric(20,8),
  "gain_rate" numeric(12,8),
  "entry_spacing" numeric(12,8),
  "entry_regime" text,
  "config_version" integer,
  "config_snapshot" jsonb,
  "strategy_version" text,
  "ath_transition_key" text,
  "ath_period_key" text,
  "previous_run_id" uuid,
  "reset_idempotency_key" text,
  "completed_at" timestamp with time zone,
  "last_reconciled_at" timestamp with time zone,
  "last_error" text,
  "lease_owner" uuid,
  "lease_until" timestamp with time zone,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
  "slot_notional_quote" numeric,
  "slot_count" integer,
  "reconciliation_checkpoint" jsonb,
 primary key("id")
);
alter table coinops.robot_v1_live_runs enable row level security;
alter table coinops.robot_v1_live_runs force row level security;
create table coinops.robot_v1_live_slots (
  "id" uuid default gen_random_uuid(),
  "run_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "slot_number" integer,
  "entry_state" text,
  "target_buy_price" numeric(24,8),
  "entry_reference_price" numeric(24,8),
  "operation_sequence" integer,
  "entry_origin" text,
  "operational_rank" integer,
  "post_ath_group" text,
  "post_ath_group_rank" integer,
  "position_quantity" numeric(28,12),
  "position_committed_brl" numeric(20,8),
  "missed_at" timestamp with time zone,
  "last_take_profit_price" numeric(24,8),
  "last_credited_sell_client_order_id" text,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
  "position_committed_quote" numeric,
 primary key("id")
);
alter table coinops.robot_v1_live_slots enable row level security;
alter table coinops.robot_v1_live_slots force row level security;
create table coinops.robot_v1_live_orders (
  "id" uuid default gen_random_uuid(),
  "run_id" uuid,
  "slot_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "slot_number" integer,
  "operation_sequence" integer,
  "side" text,
  "purpose" text,
  "revision" integer,
  "client_order_id" text,
  "exchange_order_id" text,
  "status" text,
  "requested_quantity" numeric(28,12),
  "requested_quote" numeric(20,8),
  "price" numeric(24,8),
  "reserved_notional_brl" numeric(20,8),
  "executed_quantity" numeric(28,12),
  "cumulative_quote" numeric(20,8),
  "fee_base" numeric(28,12),
  "fee_quote" numeric(20,8),
  "fee_other" jsonb,
  "trades_reconciled" boolean,
  "submission_guarded_at" timestamp with time zone,
  "strategy_decision_id" text,
  "config_version" integer,
  "config_snapshot" jsonb,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
  "reserved_notional_quote" numeric,
  "account_order_unsent_receipt" jsonb,
 primary key("id")
);
alter table coinops.robot_v1_live_orders enable row level security;
alter table coinops.robot_v1_live_orders force row level security;
create table coinops.robot_v1_live_fills (
  "id" uuid default gen_random_uuid(),
  "order_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "symbol" text,
  "exchange_trade_id" text,
  "quantity" numeric(28,12),
  "quote_quantity" numeric(20,8),
  "commission" numeric(28,12),
  "commission_asset" text,
  "commission_brl" numeric(20,8),
  "fee_fx_source" text,
  "fee_fx_observed_at" timestamp with time zone,
  "filled_at" timestamp with time zone,
  "collected_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
  "commission_quote" numeric,
 primary key("id")
);
alter table coinops.robot_v1_live_fills enable row level security;
alter table coinops.robot_v1_live_fills force row level security;
create table coinops.robot_v1_live_events (
  "id" uuid default gen_random_uuid(),
  "run_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "event_key" text,
  "event_type" text,
  "slot_number" integer,
  "details" jsonb,
  "observed_at" timestamp with time zone default now(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
 primary key("id")
);
alter table coinops.robot_v1_live_events enable row level security;
alter table coinops.robot_v1_live_events force row level security;
create table coinops.robot_v1_live_alerts (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "asset" text,
  "alert_key" text,
  "severity" text,
  "code" text,
  "details" jsonb,
  "first_seen_at" timestamp with time zone default now(),
  "last_seen_at" timestamp with time zone default now(),
  "resolved_at" timestamp with time zone,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "quote_asset" text,
 primary key("id")
);
alter table coinops.robot_v1_live_alerts enable row level security;
alter table coinops.robot_v1_live_alerts force row level security;
create table coinops.operators (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "status" text,
  "kill_switch" boolean,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
 primary key("id")
);
alter table coinops.operators enable row level security;
alter table coinops.operators force row level security;
create table coinops.exchange_accounts (
  "id" uuid default gen_random_uuid(),
  "operator_id" uuid,
  "display_name" text,
  "status" text,
  "credential_ref" text,
  "executor_profile" text,
  "is_legacy_default" boolean,
  "kill_switch" boolean,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "executor_shard_id" text,
  "onboarding_environment" text,
 primary key("id")
);
alter table coinops.exchange_accounts enable row level security;
alter table coinops.exchange_accounts force row level security;
create table coinops.trading_engines (
  "id" uuid default gen_random_uuid(),
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "environment" text,
  "symbol" text,
  "base_asset" text,
  "quote_asset" text,
  "ath_reference_symbol" text,
  "status" text,
  "kill_switch" boolean,
  "legacy_compatible" boolean,
  "hard_cap_quote" numeric(28,12),
  "config" jsonb,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "strategy_config_pending" boolean,
  "executor_shard_id" text,
  "order_owner_prefix" text,
  "slot_count" integer,
 primary key("id")
);
alter table coinops.trading_engines enable row level security;
alter table coinops.trading_engines force row level security;
create table coinops.account_quote_caps (
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "quote_asset" text,
  "hard_cap_quote" numeric(28,12),
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
 primary key("exchange_account_id","quote_asset")
);
alter table coinops.account_quote_caps enable row level security;
alter table coinops.account_quote_caps force row level security;
create table coinops.robot_v1_live_adjustment_items (
  "id" uuid default gen_random_uuid(),
  "batch_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "symbol" text,
  "quote_asset" text,
  "slot_number" integer,
  "physical_slot_id" text,
  "amount_quote" numeric(20,8),
  "gain_units" integer,
  "balance_before" numeric(20,8),
  "balance_after" numeric(20,8),
  "monthly_before" integer,
  "monthly_after" integer,
  "lifetime_before" integer,
  "lifetime_after" integer,
  "open_at_time" boolean,
  "position_committed_quote" numeric(20,8),
  "operation_sequence" integer,
  "period_key" text,
  "created_at" timestamp with time zone default now(),
 primary key("id")
);
alter table coinops.robot_v1_live_adjustment_items enable row level security;
alter table coinops.robot_v1_live_adjustment_items force row level security;
create table coinops.executor_shards (
  "id" text,
  "egress_ipv4" inet,
  "enabled" boolean,
  "binance_limit_per_min" integer,
  "admission_ratio" numeric(5,4),
  "incremental_engine_weight" integer,
  "created_at" timestamp with time zone default now(),
 primary key("id")
);
alter table coinops.executor_shards enable row level security;
alter table coinops.executor_shards force row level security;
create table coinops.watchdog_incidents (
  "incident_id" uuid default gen_random_uuid(),
  "shard_id" text,
  "account_id" uuid,
  "engine_id" uuid,
  "market" text,
  "incident_key" text,
  "detected_condition" text,
  "severity" text,
  "state_before" text,
  "state_after" text,
  "actions_taken" jsonb,
  "opened_at" timestamp with time zone default now(),
  "last_seen_at" timestamp with time zone default now(),
  "last_recovery_attempt_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  "recovery_duration_ms" bigint,
  "result" text,
  "error_code" text,
 primary key("incident_id")
);
alter table coinops.watchdog_incidents enable row level security;
alter table coinops.watchdog_incidents force row level security;
create table coinops.robot_v1_live_selective_contribution_allocations (
  "id" uuid default gen_random_uuid(),
  "batch_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "symbol" text,
  "quote_asset" text,
  "slot_number" integer,
  "amount_quote" numeric(20,8),
  "status" text,
  "source" text,
  "slot_state_at_creation" text,
  "operation_sequence_at_creation" integer,
  "balance_before" numeric(20,8),
  "created_at" timestamp with time zone default now(),
  "applied_at" timestamp with time zone,
  "applied_operation_sequence" integer,
  "cancelled_at" timestamp with time zone,
 primary key("id")
);
alter table coinops.robot_v1_live_selective_contribution_allocations enable row level security;
alter table coinops.robot_v1_live_selective_contribution_allocations force row level security;
create table coinops.strategy_bulk_batches (
  "id" uuid default gen_random_uuid(),
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "operator_id" uuid,
  "created_by" uuid,
  "idempotency_key" uuid,
  "request_payload" jsonb,
  "selected_count" integer,
  "admission_cursor" integer,
  "admission_failures" jsonb,
  "rollback_of" uuid,
  "status" text,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "applied_at" timestamp with time zone,
 primary key("id")
);
alter table coinops.strategy_bulk_batches enable row level security;
alter table coinops.strategy_bulk_batches force row level security;
create table coinops.strategy_bulk_engine_updates (
  "id" uuid default gen_random_uuid(),
  "batch_id" uuid,
  "product_id" uuid,
  "tenant_id" uuid,
  "user_id" uuid,
  "operator_id" uuid,
  "exchange_account_id" uuid,
  "trading_engine_id" uuid,
  "run_id" uuid,
  "profile_id" uuid,
  "symbol" text,
  "quote_asset" text,
  "strategy_version_before" integer,
  "strategy_version_after" integer,
  "old_values" jsonb,
  "new_values" jsonb,
  "status" text,
  "error_code" text,
  "created_at" timestamp with time zone default now(),
  "updated_at" timestamp with time zone default now(),
  "applied_at" timestamp with time zone,
  "parameter_key" text,
  "apply_policy" text,
  "requires_order_reconciliation" boolean,
 primary key("id")
);
alter table coinops.strategy_bulk_engine_updates enable row level security;
alter table coinops.strategy_bulk_engine_updates force row level security;
create table coinops.account_execution_policies (
  "exchange_account_id" uuid,
  "operator_id" uuid,
  "contract" text,
  "status" text,
  "request_id" uuid,
  "executor_version" text,
  "required_shards" text[],
  "proofs" jsonb,
  "updated_at" timestamp with time zone,
 primary key("exchange_account_id")
);
alter table coinops.account_execution_policies enable row level security;
alter table coinops.account_execution_policies force row level security;
create table coinops.account_order_budget_reservations (
  "client_order_id" text,
  "exchange_account_id" uuid,
  "operator_id" uuid,
  "trading_engine_id" uuid,
  "executor_shard_id" text,
  "reserved_at" timestamp with time zone,
  "acknowledged_at" timestamp with time zone,
  "protection_orders" integer,
 primary key("client_order_id")
);
alter table coinops.account_order_budget_reservations enable row level security;
alter table coinops.account_order_budget_reservations force row level security;
create table coinops.account_order_budget_probe_leases (
  "exchange_account_id" uuid,
  "operator_id" uuid,
  "lease_owner" uuid,
  "expires_at" timestamp with time zone,
 primary key("exchange_account_id")
);
alter table coinops.account_order_budget_probe_leases enable row level security;
alter table coinops.account_order_budget_probe_leases force row level security;

create table coinops.account_executor_connections (
  "exchange_account_id" uuid,
  "operator_id" uuid,
  "executor_shard_id" text,
  "environment" text,
  "credential_ref" text,
  "status" text,
  "checked_at" timestamp with time zone,
  "validation_evidence" jsonb
);
alter table coinops.account_executor_connections enable row level security;
alter table coinops.account_executor_connections force row level security;
