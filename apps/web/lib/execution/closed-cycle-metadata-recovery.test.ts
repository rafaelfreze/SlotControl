import assert from "node:assert/strict";
import test from "node:test";
import { isClosedCycleMetadataRecovery, logicalCycleDecisionStatus } from "./closed-cycle-metadata-recovery.ts";
import { planStrategyClosedSlot, STRATEGY_VERSION } from "./strategy-engine.ts";

const scope = { product_id: "p", tenant_id: "t", user_id: "u", operator_id: "o", exchange_account_id: "a", trading_engine_id: "e", quote_asset: "BRL" };
const context = { asset: "BTC" as const, cycleId: "run", observedAt: new Date().toISOString(), slotCount: 25 };
const slots = Array.from({length:25}, (_,i) => ({id:"s"+i,slotNumber:i+1,operationSequence:1,buyPrice:300000-i*1000,
  balanceQuote:15,operationalRank:i+1,monthlyTargetReached:false,state:(i===0?"CLOSED":"PLANNED") as "CLOSED"|"PLANNED"}));
const plan = planStrategyClosedSlot(context, slots, "s0");
const stored = (decision: typeof plan.decisions[number]) => ({...scope,...decision,strategy_version:STRATEGY_VERSION,
  environment:"REAL",operation_sequence:1,result:"DISPATCHED",created_at:"2026-12-06T10:00:00Z",
  dispatched_at:"2026-12-06T10:00:01Z",completed_at:null,exchange_ack_at:null,error:null});

test("only exact closed-cycle metadata incident qualifies; no financial or generic reset error", () => {
 const code="COINOPS_STRATEGY_DECISION_UPDATE_FAILED";
 assert.equal(isClosedCycleMetadataRecovery(code,{stage:"RESTART_CYCLE",root_code:code}),true);
 for(const details of [undefined,{stage:"ARM_ENTRY",root_code:code},{stage:"RESTART_CYCLE",root_code:"EXECUTOR_BINANCE_RESULT_UNKNOWN"}])
  assert.equal(isClosedCycleMetadataRecovery(code,details),false);
 assert.equal(isClosedCycleMetadataRecovery("COINOPS_LIVE_RESET_FAILED",{stage:"RESTART_CYCLE",root_code:"COINOPS_LIVE_RESET_FAILED"}),false);
});
test("only unchanged COMPLETE_CYCLE/REANCHOR markers reuse original dispatch; pending uses normal CAS", () => {
 assert.equal(plan.mode,"GLOBAL_RESET");
 for(const decision of plan.decisions){
  const row=stored(decision);
  assert.equal(logicalCycleDecisionStatus(decision,row,scope,1),"DISPATCHED");
  assert.equal(logicalCycleDecisionStatus(decision,{...row,result:"PENDING",dispatched_at:null},scope,1),"PENDING");
  for(const patch of [{action_type:"ARM_NEXT_BUY"},{cycle_id:"other"},{trading_engine_id:"sibling"},{environment:"TESTNET"},
   {target_notional:1},{operation_sequence:2},{reason:"changed"},{expected_next_state:"ARMED"},
   {result:"COMPLETED"},{exchange_ack_at:new Date().toISOString()},{error:"uncertain"},{dispatched_at:null},
   {created_at:"invalid"},{dispatched_at:"2999-01-01T00:00:00Z"}])
    assert.throws(()=>logicalCycleDecisionStatus(decision,{...row,...patch},scope,1),/CYCLE_INTENT_UNPROVEN/);
  assert.throws(()=>logicalCycleDecisionStatus({...decision,action_type:"ARM_NEXT_BUY"},row,scope,1),/CYCLE_INTENT_UNPROVEN/);
 }
});