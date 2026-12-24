/** This proves only a prospective price is uncommitted, never an entry or a
 * balance transfer. The SQL CAS repeats the proof against locked ledger rows. */
export function settledGoalHeldLevel(slot: {
  entry_state: string; position_quantity: number | string; missed_at: string | null;
  operation_sequence: number; last_credited_sell_client_order_id: string | null;
}, orders: readonly {
  operation_sequence: number; status: string; side: string; purpose: string; client_order_id: string;
  executed_quantity: number | string; cumulative_quote: number | string; trades_reconciled: boolean;
}[], reached: boolean, eligible: boolean) {
  if (slot.entry_state !== "CLOSED" || Number(slot.position_quantity) !== 0 || slot.missed_at !== null
    || !reached || eligible || !slot.last_credited_sell_client_order_id) return false;
  const terminal = (status: string) => ["FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"].includes(status);
  if (orders.some(order => !terminal(order.status))) return false;
  const current = orders.filter(order => order.operation_sequence === slot.operation_sequence);
  return current.length > 0 && current.every(order => order.trades_reconciled === true
    && terminal(order.status))
    && current.some(order => order.side === "SELL" && order.purpose === "TP" && order.status === "FILLED" && order.trades_reconciled === true
      && order.client_order_id === slot.last_credited_sell_client_order_id
      && Number(order.executed_quantity) > 0 && Number(order.cumulative_quote) > 0);
}
