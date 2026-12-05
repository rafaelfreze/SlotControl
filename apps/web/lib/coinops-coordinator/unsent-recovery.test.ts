import assert from "node:assert/strict";
import test from "node:test";
import { mayReadGenerationUnsent } from "./unsent-recovery.ts";
const order = { run_id: "run", slot_id: "slot", operation_sequence: 1, strategy_decision_id: "initial",
  status: "PREPARED", side: "BUY", purpose: "INITIAL", exchange_order_id: null,
  executed_quantity: 0, cumulative_quote: 0, submission_guarded_at: new Date().toISOString() };
const decision = { decision_id: "initial", cycle_id: "run", slot_id: "slot", operation_sequence: 1,
  action_type: "OPEN_INITIAL_MARKET", result: "DISPATCHED", dispatched_at: new Date().toISOString(), exchange_ack_at: null, completed_at: null };
test("INITIAL and owned TP/ENTRY may request durable evidence without loosening legacy unsent recovery", () => {
  assert.equal(mayReadGenerationUnsent(order, decision), true);
  assert.equal(mayReadGenerationUnsent({ ...order, side: "SELL", purpose: "TP" }, { ...decision, action_type: "CREATE_TP" }), true);
  assert.equal(mayReadGenerationUnsent({ ...order, purpose: "ENTRY" }, { ...decision, action_type: "ARM_NEXT_BUY" }), true);
  assert.equal(mayReadGenerationUnsent({ ...order, purpose: "ENTRY" }, { ...decision, action_type: "OPEN_ENTRY_MARKET" }), true);
  for (const patch of [{ executed_quantity: 0.001 }, { exchange_order_id: "1" }, { status: "NEW" }, { cumulative_quote: 1 },
    { run_id: "sibling" }, { slot_id: "other" }, { operation_sequence: 2 }, { submission_guarded_at: null }])
    assert.equal(mayReadGenerationUnsent({ ...order, ...patch }, decision), false);
  for (const patch of [{ cycle_id: "sibling" }, { decision_id: "foreign" }, { result: "PENDING" }, { dispatched_at: null },
    { exchange_ack_at: new Date().toISOString() }, { completed_at: new Date().toISOString() }, { action_type: "ARM_NEXT_BUY" }])
    assert.equal(mayReadGenerationUnsent(order, { ...decision, ...patch }), false);
  assert.equal(mayReadGenerationUnsent(order, null), false);
});
