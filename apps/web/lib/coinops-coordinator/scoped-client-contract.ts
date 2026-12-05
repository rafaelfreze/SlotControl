/** Restricted native Auth client contract. No onboarding/admin RPCs. */
export const COORDINATOR_RPC_MAP: Readonly<Record<string,string>> = Object.freeze({
  "read_live_coordinator_assignment": "coordinator_read_live_coordinator_assignment",
  "reserve_account_order_budget": "coordinator_reserve_account_order_budget",
  "acknowledge_account_order_budget": "coordinator_acknowledge_account_order_budget",
  "claim_proven_unsent_account_order": "coordinator_claim_proven_unsent_account_order",
  "release_proven_unsent_account_order": "coordinator_release_proven_unsent_account_order",
  "prepare_robot_v1_live_order": "coordinator_prepare_robot_v1_live_order",
  "sync_robot_v1_live_order": "coordinator_sync_robot_v1_live_order",
  "authorized_partial_entry_recovery": "coordinator_authorized_partial_entry_recovery",
  "finalize_live_market_entry_reference": "coordinator_finalize_live_market_entry_reference",
  "credit_robot_v1_live_closed_slot": "coordinator_credit_robot_v1_live_closed_slot",
  "finish_strategy_bulk_engine_update": "coordinator_finish_strategy_bulk_engine_update",
  "restart_robot_v1_live_cycle": "coordinator_restart_robot_v1_live_cycle",
  "record_live_reconciliation_checkpoint": "coordinator_record_live_reconciliation_checkpoint",
  "align_live_recovery_order_cap": "coordinator_align_live_recovery_order_cap",
  "allocate_live_monthly_entry_levels": "coordinator_allocate_live_monthly_entry_levels",
  "adopt_cumulative_slot_goal": "coordinator_adopt_cumulative_slot_goal",
  "prepare_live_partial_entry_recovery": "coordinator_prepare_live_partial_entry_recovery",
  "preview_account_order_budget": "coordinator_preview_account_order_budget",
  "read_live_ledger_snapshot_compact_v4": "coordinator_read_live_ledger_snapshot_compact_v4",
  "read_executor_engine_binding": "coordinator_read_executor_engine_binding",
  "acquire_account_order_budget_probe": "coordinator_acquire_account_order_budget_probe",
  "record_account_order_budget_sample": "coordinator_record_account_order_budget_sample"
});
export const COORDINATOR_RESOURCE_MAP: Readonly<Record<string,string>> = Object.freeze({
  robot_v1_slot_gain_totals:'coordinator_slot_gain_totals',
  account_executor_connections:'coordinator_account_executor_connections',
  executor_shards:'coordinator_executor_shards'
});
export const COORDINATOR_DIRECT_RPCS = Object.freeze(['live_coordinator_authority',
  'coordinator_partition_readiness','coordinator_read_live_coordinator_assignment',
  'coordinator_release_account_order_budget_probe','record_coordinator_partition_check'] as const);
export const COORDINATOR_READ_RESOURCES = Object.freeze(["account_executor_connections","executor_shards","coordinator_account_executor_connections","coordinator_executor_shards","operators","exchange_accounts","trading_engines","account_quote_caps","account_execution_policies","account_order_budget_reservations","robot_v1_ath_profiles","robot_v1_ath_events","robot_v1_live_preparations","robot_v1_live_runs","robot_v1_live_slots","robot_v1_live_orders","robot_v1_live_fills","robot_v1_live_events","robot_v1_live_alerts","robot_v1_strategy_decisions","strategy_bulk_batches","strategy_bulk_engine_updates","robot_v1_live_selective_contribution_allocations","robot_v1_live_adjustment_items","watchdog_incidents","robot_v1_slot_gain_totals","coordinator_slot_gain_totals"] as const);
export const COORDINATOR_WRITE_RESOURCES = Object.freeze(["trading_engines","robot_v1_live_preparations","robot_v1_live_runs","robot_v1_live_slots","robot_v1_live_orders","robot_v1_ath_profiles","robot_v1_strategy_decisions","robot_v1_live_alerts","strategy_bulk_engine_updates","strategy_bulk_batches","watchdog_incidents"] as const);
export const COORDINATOR_INSERT_RESOURCES = Object.freeze(['robot_v1_live_events','robot_v1_ath_events','robot_v1_strategy_decisions','robot_v1_live_alerts'] as const);
