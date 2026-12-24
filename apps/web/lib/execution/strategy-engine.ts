import { createHash } from "node:crypto";

import { assertV1ShadowParameters, type V1Asset, type V1ShadowParameters } from "./robot-v1.ts";
import { DEFAULT_ENGINE_SLOT_COUNT, hasCompletePhysicalSlotSet, validateEngineSlotCount } from "./engine-slot-topology.ts";
import type { ExchangeSymbolInfo } from "./types.ts";
import { ENTRY_PRIORITY_POLICY, compareMonthlyProgress } from "./monthly-slot-policy.ts";

/** The same decision contract is consumed by the Shadow and Testnet adapters.
 * Transport, exchange credentials and execution environment never enter it. */
export const STRATEGY_VERSION = "4.3.1" as const;

export type StrategyActionType = "OPEN_INITIAL_MARKET" | "OPEN_ENTRY_MARKET" | "CREATE_TP" | "PLAN_LOCAL_REENTRY" | "ARM_NEXT_BUY"
  | "CANCEL_REPLACE_NEXT_BUY" | "COMPLETE_CYCLE" | "REANCHOR" | "WAIT";
export type StrategyContext = { asset: V1Asset; cycleId: string; observedAt: string; transitionKey?: string; quoteAsset?: string; slotCount?: number;
  entryPriorityPolicy?: typeof ENTRY_PRIORITY_POLICY; entryMarketPolicy?: typeof ENTRY_MARKET_POLICY };
export type StrategyCandidate = {
  id: string;
  slotNumber: number;
  operationSequence: number;
  buyPrice: number;
  balanceUsdc?: number;
  balanceQuote?: number;
  operationalRank?: number | null;
  monthlyTargetReached?: boolean;
  /** Canonical goal result. Historical policy requires N/N; cumulative policy
   * releases the complete available entry set, without including OPEN/partial. */
  monthlyEntryEligible?: boolean;
  monthlyGainCount?: number;
  priorityGainCount?: number;
  lifetimeGainCount?: number;
  postAthGroup?: "PRIMARY" | "RESERVE" | null;
  entryOrigin?: "GRID" | "REENTRY";
  levelOrigin?: "GRID" | "REENTRY";
  /** REAL adapter proof: an uncommitted prospective level, or an explicitly
   * authorized legacy MISSED operation. Never inferred for OPEN/partial. */
  marketEntryEligible?: boolean;
  /** LIVE proof of a settled, credited CLOSED operation whose prospective
   * price may be reused while its owner remains guarded by the goal. */
  levelPoolAvailable?: boolean;
  state: "PLANNED" | "ARMED" | "PARTIALLY_FILLED" | "OPEN" | "CLOSED" | "MISSED";
};
export type StrategyResidentBuy = { candidateId: string; executedQuantity: number;
  /** LIVE adapter supplies this only after ledger contribution, sizing and executor preflight. */
  capitalRefresh?: { quantityBefore: number; quantityAfter: number; notional: number } };
export type StrategyDecision = {
  decision_id: string;
  strategy_version: typeof STRATEGY_VERSION;
  asset: V1Asset;
  cycle_id: string;
  slot_id: string | null;
  operation_id: string | null;
  action_type: StrategyActionType;
  target_price: number | null;
  target_notional: number | null;
  priority: number;
  reason: string;
  expected_next_state: string;
  created_at: string;
};

export const ENTRY_MARKET_POLICY = "PRIORITY_MISSED_MARKET_V1" as const;
export const ENTRY_LEVEL_POOL_POLICY = "UNCOMMITTED_LEVEL_POOL_V1" as const;

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function assertContext(context: StrategyContext) {
  validateEngineSlotCount(context.slotCount ?? DEFAULT_ENGINE_SLOT_COUNT);
  if (!["BTC", "SOL"].includes(context.asset) || !context.cycleId || !Number.isFinite(Date.parse(context.observedAt))
    || context.entryPriorityPolicy !== undefined && context.entryPriorityPolicy !== ENTRY_PRIORITY_POLICY
    || context.entryMarketPolicy !== undefined && context.entryMarketPolicy !== ENTRY_MARKET_POLICY
    || context.quoteAsset !== undefined && !/^[A-Z0-9]{2,20}$/.test(context.quoteAsset)) {
    throw new Error("COINOPS_STRATEGY_CONTEXT_INVALID");
  }
}

function assertCandidates(candidates: readonly StrategyCandidate[], slotCount = DEFAULT_ENGINE_SLOT_COUNT) {
  validateEngineSlotCount(slotCount);
  const ids = new Set<string>();
  const physicalSlots = new Set<number>();
  for (const candidate of candidates) {
    if (!candidate.id || ids.has(candidate.id) || physicalSlots.has(candidate.slotNumber)
      || !Number.isInteger(candidate.slotNumber) || candidate.slotNumber < 1 || candidate.slotNumber > slotCount
      || !Number.isInteger(candidate.operationSequence) || candidate.operationSequence < 1
      || !Number.isFinite(candidate.buyPrice) || candidate.buyPrice <= 0
      || !Number.isFinite(candidate.balanceQuote ?? candidate.balanceUsdc)
      || (candidate.balanceQuote ?? candidate.balanceUsdc ?? 0) <= 0
      || (candidate.balanceQuote !== undefined && candidate.balanceUsdc !== undefined)
      || !["PLANNED", "ARMED", "PARTIALLY_FILLED", "OPEN", "CLOSED", "MISSED"].includes(candidate.state)) {
      throw new Error("COINOPS_STRATEGY_CANDIDATE_INVALID");
    }
    ids.add(candidate.id);
    physicalSlots.add(candidate.slotNumber);
  }
}

function candidateBalance(candidate: StrategyCandidate) { return candidate.balanceQuote ?? candidate.balanceUsdc!; }
function monthlyEligible(candidate: StrategyCandidate) {
  return candidate.operationalRank !== null
    && (candidate.monthlyEntryEligible ?? !candidate.monthlyTargetReached);
}

function monthlyPriority(a: StrategyCandidate, b: StrategyCandidate) {
  if (![a, b].every(s => Number.isInteger(s.monthlyGainCount) && s.monthlyGainCount! >= 0
    && Number.isInteger(s.lifetimeGainCount) && s.lifetimeGainCount! >= s.monthlyGainCount!
    && (s.priorityGainCount === undefined || s.priorityGainCount === s.lifetimeGainCount)))
    throw new Error("COINOPS_MONTHLY_PRIORITY_EVIDENCE_INVALID");
  return Number(Boolean(a.monthlyTargetReached)) - Number(Boolean(b.monthlyTargetReached))
    || compareMonthlyProgress({ ...a, monthlyGainCount: a.monthlyGainCount!, lifetimeGainCount: a.lifetimeGainCount!, physicalSlotNumber: a.slotNumber },
      { ...b, monthlyGainCount: b.monthlyGainCount!, lifetimeGainCount: b.lifetimeGainCount!, physicalSlotNumber: b.slotNumber });
}

function postAthAllowed(candidates: readonly StrategyCandidate[], residentBuy?: StrategyResidentBuy | null) {
  const primary = candidates.some(s => s.postAthGroup === "PRIMARY" && monthlyEligible(s)
    && ["PLANNED", "ARMED", "PARTIALLY_FILLED"].includes(s.state));
  return primary ? candidates.filter(s => s.postAthGroup === "PRIMARY" || s.entryOrigin === "REENTRY"
    || s.id === residentBuy?.candidateId || s.state === "ARMED" || s.state === "PARTIALLY_FILLED") : [...candidates];
}

/** A permutation of the existing uncommitted levels, never new capital or a
 * reanchor. The LIVE adapter must cancel/reconcile an affected resident BEFORE
 * atomically committing this allocation under the run lease. */
export function allocateMonthlyEntryLevels(context: StrategyContext, candidates: readonly StrategyCandidate[],
  floor: number, regime: "NORMAL" | "POST_ATH", residentBuy?: StrategyResidentBuy | null,
  levelPoolPolicy?: typeof ENTRY_LEVEL_POOL_POLICY) {
  assertContext(context); assertCandidates(candidates, context.slotCount);
  if (levelPoolPolicy !== undefined && levelPoolPolicy !== ENTRY_LEVEL_POOL_POLICY)
    throw new Error("COINOPS_ENTRY_LEVEL_POOL_POLICY_INVALID");
  if (!Number.isFinite(floor) || floor <= 0) throw new Error("COINOPS_STRATEGY_MARKET_INVALID");
  const resident = candidates.find(s => s.id === residentBuy?.candidateId);
  if (residentBuy && (!resident || !["ARMED", "PARTIALLY_FILLED"].includes(resident.state)
    || !Number.isFinite(residentBuy.executedQuantity) || residentBuy.executedQuantity < 0))
    throw new Error("COINOPS_STRATEGY_RESIDENT_BUY_INVALID");
  if (resident && (resident.state === "PARTIALLY_FILLED" || residentBuy!.executedQuantity > 0 || resident.buyPrice >= floor))
    return { assignments: [], requiresResidentCancel: false, nextCandidateId: resident.id, held: true };
  const allowed = regime === "POST_ATH" ? postAthAllowed(candidates, residentBuy) : [...candidates];
  const available = allowed.filter(s => monthlyEligible(s) && ["PLANNED", "ARMED"].includes(s.state) && s.buyPrice < floor);
  for (const s of available) monthlyPriority(s,s);
  const guarded = levelPoolPolicy === ENTRY_LEVEL_POOL_POLICY && available.length ? allowed.filter(s =>
    s.state === "CLOSED" && s.monthlyTargetReached === true && s.monthlyEntryEligible === false
    && s.levelPoolAvailable === true && s.buyPrice < floor) : [];
  // Keep every price in a strict permutation. Guarded owners park at the tail;
  // their money, operation, goal and CLOSED state never follow the price.
  const levels = [...available, ...guarded].sort((a,b) => b.buyPrice-a.buyPrice
    || Number(b.id === resident?.id)-Number(a.id === resident?.id) || a.slotNumber-b.slotNumber);
  const priority = [...available].sort(monthlyPriority);
  const assignments = [...priority, ...guarded.sort((a,b) => a.slotNumber-b.slotNumber)].map((s,i) => ({ id: s.id, slotNumber: s.slotNumber,
    previousPrice: s.buyPrice, price: levels[i]!.buyPrice, sourceId: levels[i]!.id,
    sourceOrigin: levels[i]!.levelOrigin ?? levels[i]!.entryOrigin ?? "GRID", rank: s.operationalRank ?? null,
    ...(s.state === "CLOSED" ? { goalHeld: true } : {}) }));
  const nextCandidateId = priority[0]?.id ?? null;
  return { assignments, nextCandidateId, held: false, requiresResidentCancel: Boolean(resident && (
    resident.id !== nextCandidateId || assignments.find(s => s.id === resident.id)?.price !== resident.buyPrice)) };
}

export function strategyOperationId(context: StrategyContext, candidate: StrategyCandidate) {
  assertContext(context);
  assertCandidates([candidate], context.slotCount);
  return hash([STRATEGY_VERSION, context.asset, context.cycleId, candidate.slotNumber, candidate.operationSequence]);
}

/** A sampled interval can prove a fill only for orders already resident when
 * that interval began. Invalid/missing evidence never implies residency. */
export function wasStrategyOrderResidentAt(residentAt: string | null, intervalStartedAt: string) {
  const start = Date.parse(intervalStartedAt);
  const resident = residentAt === null ? NaN : Date.parse(residentAt);
  return Number.isFinite(start) && Number.isFinite(resident) && resident <= start;
}

export type StrategyRecoveryEvidence = {
  slot?: { operationSequence: number; state: string; entryState: string; buyPrice: number; executedQuantity: number;
    buyFilledAt: string | null; takeProfitPrice: number | null; sellOrderId: string | null };
  archivedOperation?: { operationSequence: number; entryPrice: number; takeProfitPrice: number; executedQuantity: number };
  cycleCompleted?: boolean;
  successorInitialFilled?: boolean;
};

/** Recovery proves an exact persisted postcondition; it never dispatches an
 * action, guesses an exchange acknowledgment, or changes physical-slot state. */
export function isStrategyDecisionProven(action: StrategyActionType, targetPrice: number | null, operationSequence: number | null,
  evidence: StrategyRecoveryEvidence) {
  const slot = evidence.slot?.operationSequence === operationSequence ? evidence.slot : undefined;
  const archived = evidence.archivedOperation?.operationSequence === operationSequence ? evidence.archivedOperation : undefined;
  const samePrice = (price: number | null | undefined) => price != null && targetPrice != null && Math.abs(price - targetPrice) < 1e-9;
  const filled = Boolean(slot && slot.executedQuantity > 0 && slot.buyFilledAt && Number.isFinite(Date.parse(slot.buyFilledAt)));
  if (action === "OPEN_INITIAL_MARKET") return operationSequence === 1 && (filled || Boolean(archived && archived.executedQuantity > 0));
  if (action === "OPEN_ENTRY_MARKET") return filled || Boolean(archived && archived.executedQuantity > 0);
  if (action === "CREATE_TP") return Boolean((slot && filled && slot.sellOrderId && ["TP_ACTIVE", "CLOSED"].includes(slot.state) && samePrice(slot.takeProfitPrice))
    || (archived && archived.executedQuantity > 0 && samePrice(archived.takeProfitPrice)));
  if (action === "PLAN_LOCAL_REENTRY") return Boolean((slot && samePrice(slot.buyPrice)
    && (["PENDING", "PLANNED"].includes(slot.state) || filled)) || (archived && samePrice(archived.entryPrice)));
  if (action === "ARM_NEXT_BUY" || action === "CANCEL_REPLACE_NEXT_BUY") return Boolean((slot && samePrice(slot.buyPrice)
    && (slot.entryState === "ARMED" || filled)) || (archived && samePrice(archived.entryPrice) && archived.executedQuantity > 0));
  if (action === "COMPLETE_CYCLE") return evidence.cycleCompleted === true;
  if (action === "REANCHOR") return evidence.cycleCompleted === true && evidence.successorInitialFilled === true;
  return false;
}

function decision(context: StrategyContext, candidate: StrategyCandidate | null, action: StrategyActionType,
  targetPrice: number | null, targetNotional: number | null, priority: number, reason: string, expectedNextState: string): StrategyDecision {
  assertContext(context);
  const body = {
    strategy_version: STRATEGY_VERSION,
    asset: context.asset,
    cycle_id: context.cycleId,
    slot_id: candidate?.id ?? null,
    operation_id: candidate ? strategyOperationId(context, candidate) : null,
    action_type: action,
    target_price: targetPrice,
    target_notional: targetNotional,
    priority,
    reason,
    expected_next_state: expectedNextState
  };
  // Retry time must not create a different operation. The observation time is
  // evidence, while identity comes from the immutable cycle/slot/sequence/action.
  return { decision_id: hash([body, context.transitionKey ?? null]), ...body, created_at: new Date(context.observedAt).toISOString() };
}

function wait(context: StrategyContext, candidate: StrategyCandidate | null, reason: string) {
  return decision(context, candidate, "WAIT", candidate?.buyPrice ?? null, candidate ? candidateBalance(candidate) : null, 0, reason, candidate?.state ?? "UNCHANGED");
}

/** MARKET is allowed only for the highest-ranked eligible first operation in
 * a newly anchored cycle. Recycled slots always return to the LIMIT queue. */
export function planStrategyInitialEntry(context: StrategyContext, slot: StrategyCandidate): StrategyDecision {
  assertCandidates([slot], context.slotCount);
  if (slot.operationSequence !== 1 || !monthlyEligible(slot)
    || (slot.operationalRank === undefined ? slot.slotNumber !== 1 : slot.operationalRank !== 1))
    throw new Error("COINOPS_STRATEGY_INITIAL_SLOT_INVALID");
  if (slot.state !== "PLANNED") return wait(context, slot, "INITIAL_ENTRY_ALREADY_STARTED");
  return decision(context, slot, "OPEN_INITIAL_MARKET", slot.buyPrice, candidateBalance(slot), 100, "FIRST_ENTRY_OF_NEW_CYCLE", "OPEN");
}

export function planStrategyTakeProfit(context: StrategyContext, slot: StrategyCandidate, averageFillPrice: number,
  filters: ExchangeSymbolInfo, parameters: V1ShadowParameters, residentTakeProfit = false): StrategyDecision {
  assertCandidates([slot], context.slotCount);
  if (filters.symbol !== `${context.asset}${context.quoteAsset ?? "USDC"}`) throw new Error("COINOPS_STRATEGY_SYMBOL_MISMATCH");
  if (slot.state !== "OPEN") return wait(context, slot, "BUY_FILL_NOT_COMPLETE");
  if (residentTakeProfit) return wait(context, slot, "TAKE_PROFIT_ALREADY_RESIDENT");
  const target = calculateStrategyTakeProfit(averageFillPrice, filters.priceTick, parameters);
  return decision(context, slot, "CREATE_TP", target, candidateBalance(slot), 90, "PROTECT_CONFIRMED_BUY_FILL", "TP_ACTIVE");
}

/** A SELL target rounds up so exchange precision never lowers the frozen gain.
 * Near-integer normalization only neutralizes IEEE-754 representation noise. */
export function calculateStrategyTakeProfit(averageFillPrice: number, priceTick: number, parameters: V1ShadowParameters) {
  const { gainRate } = assertV1ShadowParameters(parameters);
  if (!Number.isFinite(averageFillPrice) || averageFillPrice <= 0 || !Number.isFinite(priceTick) || priceTick <= 0) {
    throw new Error("COINOPS_STRATEGY_FILL_INVALID");
  }
  const rawSteps = averageFillPrice * (1 + gainRate) / priceTick;
  const nearest = Math.round(rawSteps);
  const steps = Math.abs(rawSteps - nearest) < 1e-7 ? nearest : Math.ceil(rawSteps);
  return Number((steps * priceTick).toPrecision(15));
}

/** Choose one resident LIMIT BUY for the complete physical-slot queue.
 * observedFloor is the lowest price observed while these candidates were not
 * resident (or the current price for an instantaneous snapshot). A crossed
 * PLANNED level is missed evidence, never a retroactive or MARKET fill. */
export function planStrategyNextEntry(context: StrategyContext, candidates: readonly StrategyCandidate[], observedFloor: number,
  residentBuy?: StrategyResidentBuy | null): { decision: StrategyDecision; missedCandidateIds: string[]; nextCandidateId: string | null } {
  assertContext(context);
  assertCandidates(candidates, context.slotCount);
  if (!Number.isFinite(observedFloor) || observedFloor <= 0) throw new Error("COINOPS_STRATEGY_MARKET_INVALID");
  const armed = candidates.filter((candidate) => candidate.state === "ARMED" || candidate.state === "PARTIALLY_FILLED");
  if (armed.length > 1) throw new Error("COINOPS_STRATEGY_MULTIPLE_ARMED_BUYS");
  const current = residentBuy ? candidates.find((candidate) => candidate.id === residentBuy.candidateId) : armed[0];
  if (residentBuy && (!current || !["ARMED", "PARTIALLY_FILLED"].includes(current.state)
    || !Number.isFinite(residentBuy.executedQuantity) || residentBuy.executedQuantity < 0
    || (armed[0] && armed[0].id !== current.id))) throw new Error("COINOPS_STRATEGY_RESIDENT_BUY_INVALID");
  const ranked = [...candidates].filter((candidate) => monthlyEligible(candidate)
    && (candidate.state === "PLANNED" || candidate.state === "ARMED"))
    .sort((left, right) => (context.entryPriorityPolicy === ENTRY_PRIORITY_POLICY ? monthlyPriority(left,right) : right.buyPrice - left.buyPrice)
      || (left.operationalRank ?? left.slotNumber) - (right.operationalRank ?? right.slotNumber) || left.slotNumber - right.slotNumber);
  const missedCandidateIds = context.entryMarketPolicy===ENTRY_MARKET_POLICY ? []
    : ranked.filter((candidate) => candidate.state === "PLANNED" && candidate.buyPrice >= observedFloor).map((candidate) => candidate.id);
  if (current && (current.state === "PARTIALLY_FILLED" || (residentBuy?.executedQuantity ?? 0) > 0)) {
    return { decision: wait(context, current, "RESIDENT_BUY_PARTIAL_FILL_PROTECTED"), missedCandidateIds, nextCandidateId: current.id };
  }
  if (current && current.buyPrice >= observedFloor) {
    return { decision: wait(context, current, "RESIDENT_BUY_REQUIRES_RECONCILIATION"), missedCandidateIds, nextCandidateId: current.id };
  }
  const next = ranked.find((candidate) => candidate.buyPrice < observedFloor);
  if (!next) return { decision: wait(context, null, "NO_UNCROSSED_ENTRY_CANDIDATE"), missedCandidateIds, nextCandidateId: null };
  if (current?.id === next.id) {
    const refresh = residentBuy?.capitalRefresh;
    if (refresh) {
      if (![refresh.quantityBefore, refresh.quantityAfter, refresh.notional].every((v) => Number.isFinite(v) && v > 0)
        || refresh.quantityAfter <= refresh.quantityBefore || refresh.notional > candidateBalance(next) + 1e-8
        || Math.abs(refresh.quantityAfter * next.buyPrice - refresh.notional) > 1e-8)
        throw new Error("COINOPS_STRATEGY_CAPITAL_REFRESH_INVALID");
      return { decision: decision(context, next, "CANCEL_REPLACE_NEXT_BUY", next.buyPrice,
        refresh.notional, 50, "APPLIED_CONTRIBUTION_UPDATES_RESIDENT_BUY", "ARMED"),
        missedCandidateIds, nextCandidateId: current.id };
    }
    return { decision: wait(context, current, "HIGHEST_PRIORITY_BUY_ALREADY_RESIDENT"), missedCandidateIds, nextCandidateId: current.id };
  }
  return {
    decision: decision(context, next, current ? "CANCEL_REPLACE_NEXT_BUY" : "ARM_NEXT_BUY", next.buyPrice, candidateBalance(next), 50,
      context.entryPriorityPolicy === ENTRY_PRIORITY_POLICY ? "MONTHLY_GAINS_PRIORITY" : current ? "HIGHER_VALID_ENTRY_HAS_PRIORITY" : "HIGHEST_VALID_ENTRY_BELOW_MARKET", "ARMED"),
    missedCandidateIds,
    nextCandidateId: next.id
  };
}

/** Only the highest-priority eligible owner may catch up at MARKET. Legacy
 * missed history requires explicit adapter proof. One resident/partial BUY is
 * never treated as a missing order, and the adapter must settle a zero-fill
 * cancellation before preparing this decision. No burst through crossed levels. */
export function planStrategyMissedMarketEntry(context: StrategyContext, candidates: readonly StrategyCandidate[],
  observedPrice: number, regime: "NORMAL" | "POST_ATH", residentBuy?: StrategyResidentBuy | null) {
  assertContext(context); assertCandidates(candidates,context.slotCount);
  if (context.entryPriorityPolicy !== ENTRY_PRIORITY_POLICY || context.entryMarketPolicy!==ENTRY_MARKET_POLICY
    || !Number.isFinite(observedPrice) || observedPrice<=0)
    throw new Error("COINOPS_MARKET_ENTRY_CONTEXT_INVALID");
  const armed=candidates.filter(s=>["ARMED","PARTIALLY_FILLED"].includes(s.state));
  if(armed.length>1)throw new Error("COINOPS_STRATEGY_MULTIPLE_ARMED_BUYS");
  const current=residentBuy?candidates.find(s=>s.id===residentBuy.candidateId):armed[0];
  if(residentBuy && (!current || !["ARMED","PARTIALLY_FILLED"].includes(current.state)
    || !Number.isFinite(residentBuy.executedQuantity) || residentBuy.executedQuantity<0
    || armed[0] && armed[0].id!==current.id))throw new Error("COINOPS_STRATEGY_RESIDENT_BUY_INVALID");
  if(current && (current.state==="PARTIALLY_FILLED" || (residentBuy?.executedQuantity??0)>0
    || current.buyPrice>=observedPrice))return null;
  const adapted=candidates.map(s=>s.marketEntryEligible?{...s,operationalRank:s.operationalRank??s.slotNumber,
    ...(s.state==="MISSED"?{state:"PLANNED" as const}:{})}:s);
  const allowed=regime==="POST_ATH"?postAthAllowed(adapted,residentBuy):adapted;
  const owners=allowed.filter(s=>monthlyEligible(s)&&["PLANNED","ARMED"].includes(s.state)).sort(monthlyPriority);
  const selected=owners[0];
  if(!selected || selected.id===current?.id || !selected.marketEntryEligible || selected.buyPrice<observedPrice)return null;
  return { decision:decision(context,selected,"OPEN_ENTRY_MARKET",observedPrice,candidateBalance(selected),100,
    "MISSED_PRIORITY_MARKET_ENTRY","OPEN"),candidateId:selected.id,requiresResidentCancel:Boolean(current),
    referencePrice:selected.buyPrice,policy:ENTRY_MARKET_POLICY };
}

/** The primary gate applies only to new grid entries. A local reentry and an
 * already-resident BUY retain price/fill priority even if classified RESERVE. */
export function planStrategyPostAthNextEntry(context: StrategyContext,
  candidates: readonly StrategyCandidate[], observedFloor: number, residentBuy?: StrategyResidentBuy | null) {
  assertCandidates(candidates, context.slotCount);
  const allowed = postAthAllowed(candidates, residentBuy);
  return planStrategyNextEntry(context, allowed, observedFloor, residentBuy);
}

/** Adapter must persist the realised P&L/compounded balance first, and pass the
 * resulting CLOSED physical slot. The decision never mutates that history. */
export function planStrategyClosedSlot(context: StrategyContext, candidates: readonly StrategyCandidate[], closedCandidateId: string): {
  mode: "LOCAL_REENTRY" | "GLOBAL_RESET" | "MONTHLY_HOLD"; otherOpenPositions: number; decisions: StrategyDecision[];
} {
  assertContext(context);
  assertCandidates(candidates, context.slotCount);
  if (!hasCompletePhysicalSlotSet(candidates.map(candidate => candidate.slotNumber), context.slotCount ?? DEFAULT_ENGINE_SLOT_COUNT))
    throw new Error("COINOPS_STRATEGY_SLOT_COUNT_INVALID");
  const closed = candidates.find((candidate) => candidate.id === closedCandidateId);
  if (!closed || closed.state !== "CLOSED") throw new Error("COINOPS_STRATEGY_CLOSED_SLOT_INVALID");
  const otherOpenPositions = candidates.filter((candidate) => candidate.state === "OPEN" || candidate.state === "PARTIALLY_FILLED").length;
  if (otherOpenPositions) {
    if (!monthlyEligible(closed)) return {
      mode: "MONTHLY_HOLD", otherOpenPositions, decisions: [wait(context, closed,
        closed.monthlyTargetReached && !closed.monthlyEntryEligible ? "MONTHLY_TARGET_REACHED" : "GAIN_EVIDENCE_INCOMPLETE")]
    };
    const recycled = { ...closed, operationSequence: closed.operationSequence + 1 };
    return { mode: "LOCAL_REENTRY", otherOpenPositions, decisions: [
      decision(context, recycled, "PLAN_LOCAL_REENTRY", closed.buyPrice, candidateBalance(closed), 60, "OTHER_POSITION_REMAINS_OPEN", "PLANNED")
    ] };
  }
  if (!candidates.some(monthlyEligible)) {
    return { mode: "MONTHLY_HOLD", otherOpenPositions: 0, decisions: [wait(context, closed,
      candidates.every((candidate) => candidate.monthlyTargetReached) ? "ALL_MONTHLY_TARGETS_REACHED" : "GAIN_EVIDENCE_INCOMPLETE")] };
  }
  return { mode: "GLOBAL_RESET", otherOpenPositions: 0, decisions: [
    decision(context, closed, "COMPLETE_CYCLE", null, null, 80, "LAST_OPEN_POSITION_CLOSED", "COMPLETED"),
    decision(context, null, "REANCHOR", null, Number([...candidates].sort((left, right) => left.slotNumber - right.slotNumber)
      .reduce((total, candidate) => total + candidateBalance(candidate), 0).toFixed(12)), 70,
      "REBUILD_AFTER_OWNED_PENDING_BUY_CANCELLATION", "READY_FOR_INITIAL_MARKET")
  ] };
}
