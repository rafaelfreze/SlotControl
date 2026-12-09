import type { StrategyDecision } from "./strategy-engine";

type Stored = Record<string, unknown>;
export function isClosedCycleMetadataRecovery(code: string | null, details?: { stage?: unknown; root_code?: unknown } | null) {
  return code === "COINOPS_STRATEGY_DECISION_UPDATE_FAILED"
    && details?.root_code === code && details.stage === "RESTART_CYCLE";
}

/** Only administrative GLOBAL_RESET markers can reuse a proven dispatch.
 * This is never a dispatch/retry policy for an exchange order. */
export function logicalCycleDecisionStatus(expected: StrategyDecision, stored: Stored,
  scope: Record<string, string>, sequence: number): "PENDING" | "DISPATCHED" {
  const fail = (): never => { throw new Error("COINOPS_LIVE_CYCLE_INTENT_UNPROVEN"); };
  if (!["COMPLETE_CYCLE", "REANCHOR"].includes(expected.action_type)
    || Object.entries(scope).some(([k, v]) => stored[k] !== v)
    || stored.environment !== "REAL" || Number(stored.operation_sequence) !== sequence) return fail();
  for (const key of ["decision_id", "asset", "strategy_version", "cycle_id", "slot_id", "operation_id",
    "action_type", "priority", "reason", "expected_next_state"] as const)
    if (stored[key] !== expected[key]) return fail();
  for (const key of ["target_price", "target_notional"] as const)
    if (expected[key] === null ? stored[key] !== null
      : stored[key] === null || !Number.isFinite(Number(stored[key])) || Number(stored[key]) !== expected[key]) return fail();
  const created = Date.parse(String(stored.created_at));
  if (!Number.isFinite(created) || created > Date.now() + 1_000 || stored.error !== null
    || stored.completed_at !== null || stored.exchange_ack_at !== null) return fail();
  if (stored.result === "PENDING" && stored.dispatched_at === null) return "PENDING";
  const dispatched = Date.parse(String(stored.dispatched_at));
  if (stored.result !== "DISPATCHED" || !Number.isFinite(dispatched)
    || dispatched < created - 1_000 || dispatched > Date.now() + 1_000) return fail();
  return "DISPATCHED";
}