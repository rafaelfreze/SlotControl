import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as strategy from "./strategy-engine.ts";
import * as goalHeld from "./goal-held-level-pool.ts";
import * as monthlyPolicy from "./monthly-slot-policy.ts";
import * as topology from "./engine-slot-topology.ts";
import * as crypto from "node:crypto";

function fixture(mode: "safe" | "fill" | "ambiguous" | "sizing" | "race" | "partial" = "safe") {
  const calls: string[] = [], events: unknown[] = [];
  const slots = Array.from({length:25}, (_,i) => ({ id:`slot:${i+1}`, slot_number:i+1,
    entry_state:i<2?"OPEN":i<5?"CLOSED":i===5?"ARMED":"PLANNED", missed_at:null,
    operation_sequence:i<5?2:1, target_buy_price:Math.floor(283272*.97**i),
    entry_reference_price:Math.floor(283272*.97**i), operational_rank:i<2?null:i<5?i+1:i-4,
    position_quantity:i<2?.00005:0, entry_origin:"GRID", post_ath_group:"PRIMARY",
    last_credited_sell_client_order_id:i>=2&&i<5?`credited:${i+1}`:null }));
  const active = { id:"buy", slot_id:"slot:6", operation_sequence:1, side:"BUY", purpose:"ENTRY",
    price:slots[5]!.target_buy_price, status:"NEW", executed_quantity:mode==="partial"?.00001:0,
    cumulative_quote:0, reserved_notional_brl:14.5953, requested_quantity:.00006, requested_quote:null,
    exchange_order_id:"exchange-buy", client_order_id:"own-buy", trades_reconciled:false };
  const orders = [active, ...[3,4,5].map(n=>({...active, id:`sell:${n}`, slot_id:`slot:${n}`,
    operation_sequence:2, side:"SELL", purpose:"TP", status:"FILLED", executed_quantity:.00005,
    cumulative_quote:15.8, trades_reconciled:true, client_order_id:`credited:${n}`}))];
  const ledger = {slots, orders, accounts:slots.map(s=>({slot_number:s.slot_number,balance_brl:15}))};
  const state = { observed_at:new Date().toISOString(), price:{price:275450}, supports_unfilled_buy_cancel:true,
    filters:{quantityStep:.00001,minQuantity:.00001,maxQuantity:1,minNotional:mode==="sizing"?20:10},
    balances:[{asset:"BRL",free:100}], open_orders:mode==="ambiguous"?[]:[{
      id:"exchange-buy",clientOrderId:"own-buy",side:"BUY",status:"NEW",executedQuantity:0,price:active.price}] };
  const run = {id:"run",trading_engine_id:"engine",asset:"BTC",quote_asset:"BRL",user_id:"user",
    slot_count:25,entry_regime:"NORMAL",config_version:1,lease_owner:"lease",
    config_snapshot:{entry_priority_policy:monthlyPolicy.ENTRY_PRIORITY_POLICY},engine:{executor_shard_id:"executor-02"}};
  const ranks = slots.map(s=>({ physicalSlotNumber:s.slot_number, operationalRank:s.entry_state==="CLOSED"?null:s.operational_rank,
    monthlyTargetReached:s.entry_state==="CLOSED",eligibleForNewEntry:["PLANNED","ARMED"].includes(s.entry_state),
    monthlyGainCount:s.entry_state==="CLOSED"?2:0,lifetimeGainCount:s.entry_state==="CLOSED"?2:0,
    priorityGainCount:s.entry_state==="CLOSED"?2:0,monthlyGainTarget:2,
    goal:{policy:"CUMULATIVE_LIFETIME_V1",target:2} }));
  const service = { async rpc(name:string, args:Record<string,unknown>) {
    assert.equal(name,"allocate_live_monthly_entry_levels"); calls.push("CAS");
    assert.equal((args.p_context as Record<string,unknown>).level_pool_policy,strategy.ENTRY_LEVEL_POOL_POLICY);
    for(const a of args.p_assignments as Array<{id:string,price:number,rank:number|null,goalHeld?:boolean}>) {
      const slot=slots.find(s=>s.id===a.id)!; assert.equal(slot.entry_state,a.goalHeld?"CLOSED":"PLANNED");
      if(a.goalHeld)assert.equal(a.rank,slot.operational_rank,"CLOSED keeps persisted rank despite computed null eligibility rank");
      if(mode!=="race")Object.assign(slot,{target_buy_price:a.price,entry_reference_price:a.price,operational_rank:a.rank});
    }
    return {error:null,data:{price_sources:{}}};
  }};
  const dependencies:Record<string,unknown>={ "./strategy-engine":{...strategy,
    planStrategyMissedMarketEntry:()=>null,planStrategyNextEntry:()=>({missedCandidateIds:[],decision:{action_type:"WAIT",reason:"DONE"}})},
    "./goal-held-level-pool":goalHeld,"./monthly-slot-policy":monthlyPolicy,
    "./engine-slot-topology":topology,
    "node:crypto":crypto,
    "./market-entry-policy":{planExplicitMissedMarketRecovery:()=>null},
    "./live-executor-health":{loadLiveEngineExecutorStatus:async()=>({gate:"LIVE_EXECUTOR_ACTIVE"})},
    "./live-entry-capital-refresh":{canRestoreUnfilledEntry:()=>false,planLiveEntryCapitalRefresh:()=>null},
    "./robot-v1-live-cycle":{LIVE_ACTIVE_ORDER_STATUSES:new Set(["PREPARED","NEW","PARTIALLY_FILLED"])},
    "./live-executor-transport":{readLiveExecutorState:async()=>{calls.push("fresh-read");return state;}} };
  const compiled=ts.transpileModule(readFileSync(new URL("./robot-v1-live-server.ts",import.meta.url),"utf8"),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports:Record<string,unknown>={};
  new Function("require","exports","f",compiled+`
    validateRunEngine=async()=>{};entryBlocked=()=>false;recordEntryBnbFeeAdvisory=async()=>{};
    scopedPreparation=async()=>({live_enabled:true,kill_switch:false,max_order_notional_brl:15,max_total_exposure_brl:375,monthly_target:2});
    quoteCap=async()=>375;exposure=async()=>({BTC:0,global:0});monthly=async()=>f.ranks;
    hasPriorityWatchdogStaleAlert=async()=>false;holdEntryForQuoteBalance=async()=>false;
    renewLease=async()=>{};event=async(...a)=>f.events.push(a);
    cancelOwnedEntry=async(_s,_r,o,onlyNew)=>{if(!onlyNew)throw Error('ONLY_NEW_REQUIRED');f.calls.push('cancel-confirm');
      if(f.mode==='fill')return false;o.status='CANCELED';return true;};
    updateSlot=async(_s,_r,s,patch)=>{f.calls.push('slot-update');Object.assign(s,patch);};
    runRows=async()=>f.ledger;
    exports.execute=()=>armNextEntry(f.service,f.run,f.ledger,f.state);
  `)((n:string)=>dependencies[n]??{},exports,{run,service,ledger,state,ranks,events,calls,mode});
  return { execute:exports.execute as ()=>Promise<string>,calls,slots,orders,run,events };
}

test("actual LIVE handler: only-new confirmation precedes atomic permutation; guarded slots remain CLOSED",async()=>{
  const f=fixture();assert.equal(await f.execute(),"DONE");
  assert.deepEqual(f.calls,["cancel-confirm","slot-update","fresh-read","CAS"]);
  assert.equal(f.slots[5]!.target_buy_price,266530);
  assert.ok(f.slots.slice(2,5).every(s=>s.entry_state==="CLOSED"&&s.operation_sequence===2&&s.position_quantity===0));
  assert.ok(f.slots.slice(0,2).every(s=>s.entry_state==="OPEN"&&s.position_quantity===.00005));
});
test("fill race, ambiguous order, inadequate own sizing, partial and CAS mismatch cannot replace",async()=>{
  for(const [mode,result] of [["fill","ENTRY_FILLED_DURING_REPLACEMENT"],["ambiguous","PRIORITY_RESIDENT_CONFIRMATION_PENDING"],
    ["sizing","PRIORITY_SIZING_HOLD"],["partial","BUY_PARTIAL"]] as const){
    const f=fixture(mode);assert.equal(await f.execute(),result);assert.ok(!f.calls.includes("CAS"));
    assert.equal(f.slots[5]!.target_buy_price,243255);
  }
  const race=fixture("race");await assert.rejects(race.execute(),/READBACK_MISMATCH/);
});
