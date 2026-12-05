/** Eligibility to ask the native executor for its immutable generation
 * rejection. This predicate never proves absence and never authorizes POST. */
export function mayReadGenerationUnsent(order: {
  run_id: string; slot_id: string; operation_sequence: number; strategy_decision_id: string | null;
  status: string; side: string; purpose: string; exchange_order_id: string | null;
  executed_quantity: number | string; cumulative_quote: number | string; submission_guarded_at: string | null;
}, decision: {
  decision_id: string; cycle_id: string; slot_id: string | null; operation_sequence: number | null;
  action_type: string; result: string; dispatched_at: string | null; exchange_ack_at: string | null; completed_at: string | null;
} | null) {
  const action = order.side === "SELL" && order.purpose === "TP" ? ["CREATE_TP"]
    : order.side === "BUY" && order.purpose === "INITIAL" ? ["OPEN_INITIAL_MARKET"]
      : order.side === "BUY" && order.purpose === "ENTRY" ? ["ARM_NEXT_BUY", "OPEN_ENTRY_MARKET"] : [];
  return order.status === "PREPARED" && Boolean(order.submission_guarded_at) && Boolean(order.strategy_decision_id)
    && order.exchange_order_id === null && Number(order.executed_quantity) === 0 && Number(order.cumulative_quote) === 0
    && decision?.decision_id === order.strategy_decision_id && decision.cycle_id === order.run_id
    && decision.slot_id === order.slot_id && decision.operation_sequence === order.operation_sequence
    && action.includes(decision.action_type) && decision.result === "DISPATCHED" && decision.dispatched_at !== null
    && Number.isFinite(Date.parse(decision.dispatched_at)) && decision.exchange_ack_at === null && decision.completed_at === null;
}
