import assert from "node:assert/strict";
import test from "node:test";
import { ENTRY_LEVEL_POOL_POLICY, allocateMonthlyEntryLevels, type StrategyCandidate } from "./strategy-engine.ts";
import { settledGoalHeldLevel } from "./goal-held-level-pool.ts";

const context = { asset: "BTC" as const, cycleId: "engine:run", observedAt: "2026-12-24T12:00:00Z" };
const fixture = (n = 25): StrategyCandidate[] => Array.from({ length: n }, (_, i) => ({
  id: `slot:${i+1}`, slotNumber: i+1, operationSequence: i < 5 ? 2 : 1,
  buyPrice: Math.floor(283272 * .97 ** i), balanceQuote: i < 5 ? 15.8 : 15,
  state: i < 2 ? "OPEN" : i < 5 ? "CLOSED" : i === 5 ? "ARMED" : "PLANNED",
  monthlyTargetReached: i >= 2 && i < 5, monthlyEntryEligible: i >= 5,
  monthlyGainCount: i >= 2 && i < 5 ? 2 : 0, lifetimeGainCount: i >= 2 && i < 5 ? 2 : 0,
  operationalRank: i < 5 ? null : i-4, levelPoolAvailable: i >= 2 && i < 5,
  entryOrigin: "GRID", postAthGroup: i < 15 ? "PRIMARY" : "RESERVE",
}));
const allocate = (rows: StrategyCandidate[], floor = 275450, regime: "NORMAL" | "POST_ATH" = "NORMAL") =>
  allocateMonthlyEntryLevels({ ...context, slotCount: rows.length }, rows, floor, regime,
    { candidateId: "slot:6", executedQuantity: 0 }, ENTRY_LEVEL_POOL_POLICY);

test("Rafael: guarded 3/4/5 donate levels; 6 receives 266530 with its own 15 BRL", () => {
  const rows = fixture(), before = structuredClone(rows), result = allocate(rows);
  assert.equal(result.nextCandidateId, "slot:6"); assert.equal(result.requiresResidentCancel, true);
  assert.equal(result.assignments.find(a => a.id === "slot:6")!.price, 266530);
  assert.equal(result.assignments.find(a => a.id === "slot:6")!.sourceId, "slot:3");
  assert.equal(rows[5]!.balanceQuote, 15); assert.deepEqual(rows, before);
  assert.equal(result.assignments.filter(a => a.goalHeld).length, 3);
  assert.deepEqual(result.assignments.map(a => a.price).sort((a,b) => a-b),
    result.assignments.map(a => a.previousPrice).sort((a,b) => a-b));
  assert.ok(!result.assignments.some(a => a.id === "slot:1" || a.id === "slot:2"));
  const after = rows.map(s => ({ ...s, buyPrice: result.assignments.find(a => a.id === s.id)?.price ?? s.buyPrice }));
  assert.equal(allocate(after).requiresResidentCancel, false);
  assert.ok(allocate(after).assignments.every(a => a.price === a.previousPrice));
  assert.equal(allocateMonthlyEntryLevels(context, rows, 275450, "NORMAL").assignments[0]!.price, rows[5]!.buyPrice,
    "legacy calls retain legacy semantics");
});

test("unproven, crossed, partial and goal-released operations cannot donate", () => {
  for (const patch of [{ levelPoolAvailable: false }, { state: "OPEN" }, { state: "MISSED" },
    { monthlyEntryEligible: true }, { monthlyTargetReached: false }, { buyPrice: 300000 }]) {
    const rows = fixture(); Object.assign(rows[2]!, patch);
    assert.ok(!allocate(rows).assignments.some(a => a.goalHeld && a.id === "slot:3"));
  }
  const rows = fixture(); rows[5]!.state = "PARTIALLY_FILLED";
  assert.equal(allocate(rows).held, true); assert.deepEqual(allocate(rows).assignments, []);
});

test("25/50/100 slots, PRIMARY/RESERVE, month and year release preserve identity and levels", () => {
  for (const n of [25, 50, 100]) {
    const rows = fixture(n), result = allocate(rows, 275450, "POST_ATH");
    assert.ok(result.assignments.every(a => a.slotNumber <= 15));
    assert.equal(result.nextCandidateId, "slot:6");
    const january = rows.map(s => s.state === "CLOSED" ? { ...s, state: "PLANNED" as const,
      monthlyTargetReached: false, monthlyEntryEligible: true, operationalRank: s.slotNumber-2 } : s);
    const next = allocateMonthlyEntryLevels({ ...context, slotCount: n, observedAt: "2027-01-01T04:00:00Z" },
      january, 275450, "NORMAL", null, ENTRY_LEVEL_POOL_POLICY);
    assert.equal(next.nextCandidateId, "slot:3"); assert.ok(!next.assignments.some(a => a.goalHeld));
    assert.equal(january[2]!.lifetimeGainCount, 2);
  }
  const allHeld = fixture().map(s => ({ ...s, state: "CLOSED" as const, monthlyTargetReached: true,
    monthlyEntryEligible: false, levelPoolAvailable: true }));
  assert.deepEqual(allocateMonthlyEntryLevels(context, allHeld, 300000, "NORMAL", null, ENTRY_LEVEL_POOL_POLICY).assignments, []);
});

test("settled CLOSED level requires the credited current SELL and every order reconciled", () => {
  const slot = { entry_state: "CLOSED", position_quantity: "0", missed_at: null,
    operation_sequence: 2, last_credited_sell_client_order_id: "owned-sell" };
  const orders = [{ operation_sequence: 2, status: "FILLED", side: "SELL", purpose: "TP", client_order_id: "owned-sell",
    executed_quantity: ".00005", cumulative_quote: "15.5", trades_reconciled: true }];
  assert.equal(settledGoalHeldLevel(slot, orders, true, false), true);
  for (const patch of [{ status: "NEW" }, { trades_reconciled: false }, { side: "BUY" },
    { client_order_id: "foreign" }, { operation_sequence: 1 }, { purpose: "ENTRY" }, { executed_quantity: "0" }, { cumulative_quote: "0" }])
    assert.equal(settledGoalHeldLevel(slot, [{ ...orders[0]!, ...patch }], true, false), false);
  assert.equal(settledGoalHeldLevel(slot, [...orders, { ...orders[0]!, side: "BUY", status: "PREPARED" }], true, false), false);
  assert.equal(settledGoalHeldLevel(slot, [...orders, { ...orders[0]!, operation_sequence: 1, status: "NEW" }], true, false), false);
  assert.equal(settledGoalHeldLevel({ ...slot, position_quantity: ".00001" }, orders, true, false), false);
  assert.equal(settledGoalHeldLevel(slot, orders, true, true), false);
});
