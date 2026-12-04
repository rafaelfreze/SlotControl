import { cumulativeSlotGoal, type SlotGoal } from "../../lib/execution/cumulative-slot-goal.ts";
import { MONTHLY_SLOT_TARGET,monthlyGoalsComplete } from "../../lib/execution/monthly-slot-policy.ts";
import { reconcileV1PhysicalSlotAccounts, summarizeV1ShadowOperations } from "../../lib/execution/robot-v1-audit.ts";
import { summarizeTestnetLedgerTotals, summarizeTestnetResults, testnetDiagnosticIssue, testnetPresentationHealth } from "../../lib/slotgain/testnet-results.ts";
import { selectTestnetAssetData } from "../../lib/slotgain/testnet-asset-view.ts";
import type { Props } from "./automation-mobile";
import { isOperationalOpen } from "../../lib/slotgain/operational-slot-order.ts";
import { pausedPositionCovered } from "../../lib/execution/paused-position-protection.ts";
import { configuredEngineSlotCount, hasCompletePhysicalSlotSet } from "../../lib/execution/engine-slot-topology.ts";
import { FUNDING_HOLD_LABEL, isBnbFeeAdvisory } from "./funding-warning-awareness.ts";

/** Read-only view models. They never produce strategy decisions or dispatch actions. */
export type PremiumEnvironment = "REAL" | "SHADOW" | "TESTNET";
export type PremiumHealth = { tone: "ok" | "attention" | "error"; label: string; reason: string; healthy: boolean };
export type PremiumEvent = { id: string; type: string; slotNumber: number | null; at: string; details: Record<string, unknown> };
export type PremiumOrder = {
  id: string; exchangeId: string | null; slotNumber: number; side: string; purpose: string; status: string;
  price: number | null; quantity: number | null; executedQuantity: number | null; quote: number | null;
  at: string | null; resident: boolean; raw: unknown;
};
export type PremiumSlot = {
  number: number; physicalId: string | null; rank: number | null; group: string | null; groupRank: number | null;
  state: string; label: string; tone: "open" | "armed" | "planned" | "warning" | "error" | "closed";
  entryPrice: number | null; currentPrice: number | null; tpPrice: number | null; quantity: number | null;
  balance: number | null; committed: number | null; reserved: number | null; realizedPnl: number | null;
  contributed: number | null; pendingContribution: number; valueAfterPending: number | null;
  openPnl: number | null; fees: number | null; gains: number | null; monthlyGains: number | null; goal: number; cumulativeGoal?: SlotGoal;
  targetReached: boolean; eligible: boolean | null; operationSequence: number | null; nextAction: string;
  orders: PremiumOrder[]; events: PremiumEvent[]; historicalCount: number; raw: unknown;
  plannedPrice?:number|null; priorityReason?:string;
};
export type PremiumAsset = {
  asset: "BTC" | "SOL"; symbol: string; currency: string; environment: PremiumEnvironment;
  price: number | null; capital: number | null; committed: number | null; reserved: number | null;
  exposure: number | null; freeCapital: number | null; realizedPnl: number | null; openPnl: number | null;
  fees: number | null; gains: number | null; monthlyGains: number | null; goal: number; cumulativeGoal?: SlotGoal; regime: string | null;
  gainRate: number | null; spacingRate: number | null; cap: number | null; health: PremiumHealth;
  status: string; lastCheck: string | null; cycleId: string | null; slots: PremiumSlot[];
  orders: PremiumOrder[]; events: PremiumEvent[]; alerts: Array<{ code: string; severity: string; at: string | null }>;
  openCount: number; nextCount: number; plannedCount: number; tpCount: number;
  historicalCount: number; activeIssueCount: number; raw: unknown;
  /** Intentional entry pause with fresh protective reconciliation, not trading health. */
  entryPauseProtected?: boolean;
};

const ACTIVE_ORDERS = new Set(["PREPARED", "NEW", "PARTIALLY_FILLED"]);
const ACTIVE_CYCLES = new Set(["STARTING", "GRID_ACTIVE", "POSITIONS_ACTIVE", "RESETTING"]);
const OPEN_SHADOW = new Set(["OPEN", "TP_ACTIVE", "PARTIALLY_FILLED"]);
const number = (value: unknown): number | null => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
const sum = (values: Array<number | null>): number | null => values.some((value) => value === null) ? null : values.reduce<number>((total, value) => total + (value ?? 0), 0);
const add = (left: number | null, right: number | null) => left === null || right === null ? null : left + right;
const difference = (left: number | null, right: number | null) => left === null || right === null ? null : left - right;
const fresh = (at: string | null | undefined, now: number, maxAge = 180_000) => Boolean(at && Number.isFinite(Date.parse(at)) && now - Date.parse(at) >= -60_000 && now - Date.parse(at) <= maxAge);
const rawField = (row: unknown, key: string): unknown => row && typeof row === "object" ? (row as Record<string, unknown>)[key] : undefined;
const rawText = (row: unknown, key: string): string | null => typeof rawField(row, key) === "string" ? rawField(row, key) as string : null;

function slotState(state: string, reached = false, eligible = false): Pick<PremiumSlot, "state" | "label" | "tone" | "nextAction"> {
  if (isOperationalOpen(state)) return { state: "OPEN", label: "ABERTO", tone: "open", nextAction: "Aguardar TP" };
  if (state === "NEXT_BUY" || state === "ARMED") return { state: "NEXT_BUY", label: "PRÓXIMA BUY", tone: "armed", nextAction: "Aguardar fill" };
  if (state === "ACTIVE_ERROR" || state === "ERROR") return { state: "ACTIVE_ERROR", label: "REVISAR", tone: "error", nextAction: "Auditar ocorrência" };
  if (reached && !eligible) return { state: "TARGET_REACHED", label: "META BATIDA", tone: "warning", nextAction: "Aguardar meta dos demais slots" };
  if (state === "REENTRY_WAITING" || state === "CLOSED") return { state: "REENTRY_WAITING", label: "REENTRADA", tone: "planned", nextAction: "Aguardar preço / reentrada" };
  if (state === "MISSED") return { state, label: "NÍVEL ATRAVESSADO", tone: "warning", nextAction: "Consultar evidência" };
  return { state: "PLANNED", label: "PLANEJADO", tone: "planned", nextAction: "Aguardar sua vez" };
}

function normalizeOrder(row: {
  client_order_id: string; exchange_order_id: string | null; slot_number: number; side: string; purpose: string;
  status: string; price: number | string | null; requested_quantity: number | string | null;
  executed_quantity: number | string; cumulative_quote: number | string;
}): PremiumOrder {
  const quantity = number(row.executed_quantity), quote = number(row.cumulative_quote);
  return { id: row.client_order_id, exchangeId: row.exchange_order_id, slotNumber: row.slot_number,
    side: row.side, purpose: row.purpose, status: row.status,
    price: number(row.price) ?? (quantity && quote !== null ? quote / quantity : null),
    quantity: number(row.requested_quantity) ?? quantity, executedQuantity: quantity, quote,
    at: rawText(row, "updated_at") ?? rawText(row, "created_at"),
    resident: ["NEW", "PARTIALLY_FILLED"].includes(row.status) && Boolean(row.exchange_order_id), raw: row };
}

function eventsFor(rows: Array<{ event_type: string; slot_number: number | null; observed_at: string; details: Record<string, unknown> }>): PremiumEvent[] {
  return rows.map((row, index) => ({ id: `${row.observed_at}:${row.event_type}:${row.slot_number}:${index}`,
    type: row.event_type, slotNumber: row.slot_number, at: row.observed_at, details: row.details }));
}

function emptyAsset(asset: "BTC" | "SOL", environment: PremiumEnvironment): PremiumAsset {
  return { asset, symbol: `${asset}${environment === "REAL" ? "BRL" : "USDC"}`, currency: environment === "REAL" ? "BRL" : "USDC", environment,
    price: null, capital: null, committed: null, reserved: null, exposure: null, freeCapital: null, realizedPnl: null,
    openPnl: null, fees: null, gains: null, monthlyGains: null, goal: MONTHLY_SLOT_TARGET[asset], regime: null,
    gainRate: null, spacingRate: null, cap: null,
    health: { healthy: false, tone: "attention", label: "SEM EVIDÊNCIA", reason: "Sem ciclo e ledger disponíveis neste ambiente." },
    status: "NOT_STARTED", lastCheck: null, cycleId: null, slots: [], orders: [], events: [], alerts: [],
    openCount: 0, nextCount: 0, plannedCount: 0, tpCount: 0, historicalCount: 0, activeIssueCount: 0, raw: null };
}

function liveAsset(data: Props, asset: "BTC" | "SOL", now: number): PremiumAsset {
  const base = emptyAsset(asset, "REAL"), live = data.liveAssetData?.[asset];
  const config = data.livePreparation?.configs.find((row) => row.asset === asset);
  const sizing = data.livePreparation?.sizing.find((row) => row.asset === asset);
  const native = data.engineContext?.environment === "REAL" && !data.engineContext.legacy_compatible;
  const slotCount = configuredEngineSlotCount(data.engineContext ?? { config: { slot_count: config?.slot_count } });
  const amount = (row: unknown, brl: string, quote: string) => number(rawField(row, native ? quote : brl));
  const price = number(sizing?.priceBrl);
  base.price = price; base.cap = native ? number(data.engineContext?.hard_cap_quote)
    : number(config?.max_total_exposure_brl); base.regime = config?.regime ?? null;
  base.goal = number(native ? data.nativeLiveControl?.monthlyTarget : config?.monthly_target)
    ?? MONTHLY_SLOT_TARGET[asset];
  if (!live) return base;
  const orders = live.orders.map(normalizeOrder), events = eventsFor(live.events);
  const goal = live.slotGoalPolicy ? cumulativeSlotGoal(live.slotGoalPolicy, new Date(now)) : undefined;
  if (goal) { base.goal = goal.target; base.cumulativeGoal = goal; }
  const complete=!goal && monthlyGoalsComplete(asset,live.slots.map(s=>({monthlyGainCount:
    number(live.monthlyGains.find(g=>g.slot_number===s.slot_number)?.monthly_gain_count)
      ?? (Number(live.accounts.find(a=>a.slot_number===s.slot_number)?.gain_count)===0?0:null)})),base.goal,slotCount);
  const slots = live.slots.map((row): PremiumSlot => {
    const account = live.accounts.find((item) => item.slot_number === row.slot_number);
    const monthly = live.monthlyGains.find((item) => item.slot_number === row.slot_number);
    const gains = goal ? number(monthly?.lifetime_gain_count) ?? (number(account?.gain_count) === 0 ? 0 : null)
      : number(monthly?.lifetime_gain_count ?? account?.gain_count);
    const month = number(monthly?.monthly_gain_count) ?? (gains === 0 ? 0 : null);
    const slotOrders = orders.filter((item) => item.slotNumber === row.slot_number);
    const tp = slotOrders.find((item) => item.side === "SELL" && item.resident);
    const buys = slotOrders.filter((item) => item.side === "BUY" && ACTIVE_ORDERS.has(item.status));
    const reserved = sum(buys.map((item) => {
      const intended = amount(item.raw, "reserved_notional_brl", "reserved_notional_quote")
        ?? number(rawField(item.raw, "requested_quote"))
        ?? (item.quantity !== null && item.price !== null ? item.quantity * item.price : null);
      return intended === null || item.quote === null ? null : Math.max(0, intended - item.quote);
    }));
    const committed = amount(row, "position_committed_brl", "position_committed_quote"), quantity = number(row.position_quantity);
    const marketPnl = amount(account, "market_pnl_brl", "market_pnl_quote"), fees = amount(account, "fees_brl", "fees_quote");
    const open = isOperationalOpen(row.entry_state);
    // The ledger's committed amount includes the actual entry cost. Use the
    // last filled BUY for displayed entry price; target_buy_price is an intention.
    const filledBuy = [...slotOrders].reverse().find((item) => item.side === "BUY" && (item.executedQuantity ?? 0) > 0);
    const entry = open && filledBuy?.executedQuantity && filledBuy.quote !== null ? filledBuy.quote / filledBuy.executedQuantity : number(row.target_buy_price);
    const balance = amount(account, "balance_brl", "balance_quote");
    const contributed = amount(account, "contribution_brl", "contribution_quote");
    const pendingContribution = (live.selectiveAllocations ?? [])
      .filter((allocation) => allocation.slot_number === row.slot_number && allocation.status === "PENDING")
      .reduce((total, allocation) => total + (number(allocation.amount_quote) ?? 0), 0);
    const progress = goal ? gains : month;
    const entryEligible = typeof rawField(row,"monthly_entry_eligible")==="boolean"
      ? rawField(row,"monthly_entry_eligible")===true : progress!==null&&(progress<base.goal||complete);
    return { number: row.slot_number, physicalId: null, rank: row.operational_rank,
      plannedPrice:number(row.target_buy_price),priorityReason:open?"Posição OPEN · preservar TP":buys.some(o=>o.resident)
        ?"BUY residente confirmada · prioridade desejada não substitui execução":progress===null?"Evidência de gains incompleta"
          :progress>=base.goal&&!entryEligible?"Meta atingida · aguardar próxima competência ou meta de todos os elegíveis"
            :goal?`${gains} gains lifetime · prioridade decrescente no conjunto permitido`:`${month} gains do mês · prioridade mensal decrescente no conjunto permitido`,
      group: row.post_ath_group, groupRank: row.post_ath_group_rank,
      ...slotState(row.entry_state, progress !== null && progress >= base.goal, entryEligible), entryPrice: entry, currentPrice: price,
      tpPrice: tp?.price ?? null, quantity, balance, committed, reserved,
      contributed, pendingContribution, valueAfterPending: balance === null ? null : balance + pendingContribution,
      realizedPnl: difference(marketPnl, fees), fees, openPnl: open ? price === null || quantity === null || committed === null ? null : quantity * price - committed : 0,
      gains, monthlyGains: month, goal: base.goal, cumulativeGoal: goal, targetReached: progress !== null && progress >= base.goal,
      eligible: progress === null ? null : entryEligible, operationSequence: row.operation_sequence,
      orders: slotOrders, events: events.filter((item) => item.slotNumber === row.slot_number), historicalCount: 0,
      raw: { slot: row, account, monthly } };
  });
  const committed = sum(slots.map((slot) => slot.committed)), reserved = sum(slots.map((slot) => slot.reserved));
  const capital = live.accounts.length ? sum(live.accounts.map((row) => amount(row, "balance_brl", "balance_quote"))) : null;
  const quantityStep = [number(sizing?.rules?.quantityStep), number(live.displayQuantityStep)]
    .find((step): step is number => step !== null && step > 0) ?? null;
  let unprotected = 0;
  let coverageAwaitingRule = 0;
  for (const slot of slots) {
    if (slot.state !== "OPEN") continue;
    const tps = slot.orders.filter((order) => order.side === "SELL" && order.resident);
    const tp = tps[0];
    if (tps.length !== 1 || tp.purpose !== "TP" || slot.quantity === null
      || tp.quantity === null || tp.executedQuantity === null) {
      unprotected++;
      continue;
    }
    const remaining = tp.quantity - tp.executedQuantity;
    if (remaining <= 0 || remaining > slot.quantity + 1e-10
      || quantityStep !== null && !pausedPositionCovered(slot.quantity, remaining, quantityStep)) {
      unprotected++;
    } else if (quantityStep === null && slot.quantity - remaining > 1e-10) {
      // Wait for the market rule before judging whether a residual is tradable.
      coverageAwaitingRule++;
    }
  }
  const nextCount = orders.filter((order) => order.side === "BUY" && order.resident).length;
  const invariantFailed = !hasCompletePhysicalSlotSet(slots.map((slot) => slot.number), slotCount)
    || !hasCompletePhysicalSlotSet(live.accounts.map((row) => row.slot_number), slotCount);
  const exposure = add(committed, reserved);
  const capExceeded = exposure !== null && base.cap !== null && exposure > base.cap + 1e-8;
  const hasOperationalAlert = live.alerts.some((alert) => !isBnbFeeAdvisory(alert));
  const activeIssue = Boolean(live.run.last_error) || hasOperationalAlert || unprotected > 0 || nextCount > 1 || invariantFailed || capExceeded;
  const executorActive = (native ? data.nativeLiveControl?.executor : data.livePreparation?.executor)?.gate === "LIVE_EXECUTOR_ACTIVE";
  const paused = native ? data.nativeLiveControl?.killSwitch === true || data.nativeLiveControl?.liveEnabled !== true
    : rawField(config, "kill_switch") === true || config?.live_enabled === false;
  // missed_at is historical evidence, not a current financial gate.
  // Keep it in raw slots/events/audit; only present operational facts set health.
  const healthy = !activeIssue && coverageAwaitingRule === 0 && !paused && executorActive && live.run.status === "ACTIVE"
    && fresh(live.run.last_reconciled_at, now);
  const executor = native ? data.nativeLiveControl?.executor : data.livePreparation?.executor;
  const context = data.engineContext;
  const entryPauseProtected = live.run.status === "PAUSED" && paused
    && context?.status === "ACTIVE" && context.engine_kill_switch === true
    && !context.global_kill_switch && !context.account_kill_switch && !context.strategy_config_pending
    && (native ? data.nativeLiveControl?.liveEnabled === true : config?.live_enabled === true)
    && executor?.health?.healthy === true && ["LIVE_EXECUTOR_ACTIVE", "LIVE_EXECUTOR_PROTECTED"].includes(executor.gate)
    && !live.run.last_error && fresh(live.run.last_reconciled_at, now)
    && live.displayProtectionComplete === true
    && now - Date.parse(live.run.last_reconciled_at!) >= -1_000
    && typeof live.displayOrderNamespace === "string"
    && /^(?:COR1-(?:BTC|SOL)-|C2-[0-9a-f]{10}-)$/.test(live.displayOrderNamespace)
    && orders.every((order) => order.id.startsWith(live.displayOrderNamespace!))
    && !invariantFailed && hasCompletePhysicalSlotSet(live.accounts.map((row) => row.slot_number), slotCount)
    && capital !== null && committed !== null && reserved === 0
    && slots.every((slot) => slot.quantity !== null && slot.quantity >= 0 && slot.committed !== null
      && slot.committed >= 0 && slot.balance !== null && slot.balance >= 0
      && (slot.quantity === 0 || slot.state === "OPEN"))
    && unprotected === 0 && nextCount === 0 && !capExceeded
    && slots.filter((slot) => slot.quantity !== null && slot.quantity > 0).every((slot) => {
      const tps = slot.orders.filter((order) => order.side === "SELL" && order.resident);
      return tps.length === 1 && tps[0].purpose === "TP" && slot.quantity !== null
        && tps[0].quantity !== null && tps[0].executedQuantity !== null && quantityStep !== null
        && pausedPositionCovered(slot.quantity, tps[0].quantity - tps[0].executedQuantity, quantityStep);
    })
    && orders.filter((order) => order.side === "SELL" && order.resident).every((order) => order.purpose === "TP"
      && slots.some((slot) => slot.number === order.slotNumber && slot.state === "OPEN" && (slot.quantity ?? 0) > 0))
    && live.alerts.every((row) => row.severity === "WARNING"
      && ["COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", "COINOPS_LIVE_BNB_FEE_RESERVE_MISSING"].includes(row.code))
    && !orders.some((order) => ["PREPARED", "UNKNOWN", "SUBMITTING", "PENDING_CANCEL"].includes(order.status)
      || order.side === "BUY" && order.resident
      || (order.executedQuantity ?? 0) > 0 && rawField(order.raw, "trades_reconciled") !== true);
  const fundingHold = live.alerts.length > 0 && live.alerts.every((row) => row.severity === "WARNING"
    && ["COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", "COINOPS_LIVE_BNB_FEE_RESERVE_MISSING"].includes(row.code))
    && !orders.some((order) => ["PREPARED", "UNKNOWN", "SUBMITTING", "PENDING_CANCEL"].includes(order.status)
      || (order.executedQuantity ?? 0) > 0 && rawField(order.raw, "trades_reconciled") !== true)
    && !live.run.last_error && unprotected === 0 && coverageAwaitingRule === 0 && nextCount <= 1 && !invariantFailed && !capExceeded
    && !paused && executorActive && live.run.status === "ACTIVE" && fresh(live.run.last_reconciled_at, now);
  const bnbAdvisory = live.alerts.some(isBnbFeeAdvisory);
  const quoteHold = live.alerts.some((row) => row.code === "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT");
  const fundingLabel = bnbAdvisory && quoteHold ? FUNDING_HOLD_LABEL.both : bnbAdvisory ? FUNDING_HOLD_LABEL.bnb : FUNDING_HOLD_LABEL.quote;
  const quoteReason = `O saldo Spot em ${base.currency} está abaixo do necessário para a próxima compra.`;
  const bnbReason = "A reserva de BNB para desconto nas taxas está baixa.";
  const fundingReason = [quoteHold ? quoteReason : "", bnbAdvisory ? bnbReason : "",
    quoteHold ? "Posições e TPs continuam sob reconciliação." : "O motor continua operando com as taxas Spot da Binance."].filter(Boolean).join(" ");
  return { ...base, price, capital, committed, reserved, exposure: add(committed, reserved),
    freeCapital: difference(capital, add(committed, reserved)), realizedPnl: live.accounts.length ? sum(slots.map((slot) => slot.realizedPnl)) : null,
    fees: live.accounts.length ? sum(slots.map((slot) => slot.fees)) : null, openPnl: sum(slots.map((slot) => slot.openPnl)),
    gains: slots.length ? sum(slots.map((slot) => slot.gains)) : null, monthlyGains: slots.length ? sum(slots.map((slot) => slot.monthlyGains)) : null,
    regime: live.run.entry_regime, gainRate: number(live.run.gain_rate), spacingRate: number(live.run.entry_spacing),
    entryPauseProtected,
    health: { healthy, tone: entryPauseProtected ? "ok" : fundingHold ? "attention" : activeIssue ? "error" : healthy ? "ok" : "attention", label: entryPauseProtected ? "PAUSADO · POSIÇÕES PROTEGIDAS" : fundingHold ? fundingLabel : activeIssue ? "REVISAR LIVE" : coverageAwaitingRule ? "VERIFICANDO COBERTURA DE TP" : healthy ? "OPERACIONAL" : "EM ACOMPANHAMENTO",
      reason: entryPauseProtected ? "Novas compras pausadas por você; posições e TPs antigos continuam sob reconciliação." : fundingHold ? fundingReason : live.run.last_error || (unprotected ? `${unprotected} ${unprotected === 1 ? "posição" : "posições"} com cobertura de TP a verificar.`
        : hasOperationalAlert ? "Alertas ativos no ledger." : invariantFailed ? `Evidência dos ${slotCount} slots e contas incompleta.`
          : capExceeded ? "Exposição acima do hard cap configurado." : nextCount > 1 ? "Mais de uma BUY residente."
            : paused ? "Novas entradas protegidas pelo controle do ativo." : coverageAwaitingRule ? "Aguardando o tamanho de lote da Binance para conferir o resíduo das posições."
              : !executorActive ? "Executor LIVE sem confirmação operacional atual."
              : healthy ? "Ciclo reconciliado; posições protegidas." : "Estado atual requer evidência recente.") },
    status: live.run.status, lastCheck: live.run.last_reconciled_at, cycleId: live.run.id, slots, orders, events,
    alerts: live.alerts.map((row) => ({ code: row.code, severity: row.severity, at: row.last_seen_at })),
    openCount: slots.filter((slot) => slot.state === "OPEN").length, nextCount,
    plannedCount: live.slots.filter((slot) => slot.entry_state === "PLANNED").length,
    tpCount: orders.filter((order) => order.side === "SELL" && order.resident).length,
    activeIssueCount: live.alerts.length + unprotected + coverageAwaitingRule + (live.run.last_error ? 1 : 0) + (invariantFailed ? 1 : 0) + (capExceeded ? 1 : 0) + (nextCount > 1 ? 1 : 0), raw: live };
}

function testnetAsset(data: Props, asset: "BTC" | "SOL", now: number): PremiumAsset {
  const base = emptyAsset(asset, "TESTNET"), selected = selectTestnetAssetData(data, asset), run = selected.testnetRun;
  if (!run) return base;
  const probe = data.testnet?.ok ? data.testnet.probes.find((row) => row.symbol === run.symbol) : null;
  const price = probe?.available ? number(probe.market.price) : null;
  const result = summarizeTestnetResults(selected.testnetSlots, selected.testnetOrders, price, number(run.slot_notional_usdc), { asset, cycleId: run.id, events: selected.testnetEvents });
  const health = testnetPresentationHealth(result, run, now, testnetDiagnosticIssue(data.testnet, data.testnetActionError));
  const ledger = summarizeTestnetLedgerTotals({ cycleId: run.id, slots: selected.testnetSlots }, (selected.testnetHistory || []).map((row) => ({ cycleId: row.run.id, slots: row.slots })));
  const monthly = (data.monthlyGoals || []).filter((row) => row.environment === "TESTNET" && row.asset === asset);
  const orders = selected.testnetOrders.map(normalizeOrder), events = eventsFor(selected.testnetEvents);
  const slots = result.rows.map((row): PremiumSlot => {
    const goal = monthly.find((item) => item.physicalSlotNumber === row.slot_number);
    const history = ledger.rows.filter((item) => item.slot_number === row.slot_number);
    return { number: row.slot_number, physicalId: goal?.physicalSlotId ?? null,
      rank: number(rawField(row, "operational_rank")) ?? goal?.operationalRank ?? null,
      group: rawText(row, "post_ath_group"), groupRank: number(rawField(row, "post_ath_group_rank")),
      ...slotState(row.operationalState, goal?.monthlyTargetReached, goal?.eligibleForNewEntry), entryPrice: row.entryPrice,
      currentPrice: price, tpPrice: row.hasResidentTp ? row.takeProfitPrice : null, quantity: row.closed ? 0 : row.remainingQuantity,
      balance: row.balance, committed: row.positionCapital, reserved: row.reservedBuyCapital,
      contributed: null, pendingContribution: 0, valueAfterPending: row.balance,
      realizedPnl: sum(history.map((item) => item.realizedProfit)), openPnl: row.openPnl,
      fees: row.hasUnknownFees ? null : row.feesQuote, gains: goal?.lifetimeGainCount ?? sum(history.map((item) => item.gains)),
      monthlyGains: goal?.monthlyGainCount ?? null, goal: base.goal, targetReached: goal?.monthlyTargetReached ?? false,
      eligible: goal?.eligibleForNewEntry ?? null, operationSequence: row.operation_sequence ?? null,
      orders: orders.filter((item) => item.slotNumber === row.slot_number), events: events.filter((item) => item.slotNumber === row.slot_number),
      historicalCount: row.historicalOccurrences.length, raw: { slot: row, monthly: goal } };
  });
  return { ...base, price, capital: slots.length ? result.capital : null,
    committed: slots.length ? result.committedCapital - result.reservedBuyCapital : null,
    reserved: slots.length ? result.reservedBuyCapital : null, exposure: slots.length ? result.committedCapital : null,
    freeCapital: slots.length ? result.freeCapital : null, realizedPnl: slots.length ? ledger.realizedProfit : null,
    openPnl: slots.length ? result.openPnl : null, fees: slots.length ? sum(slots.map((row) => row.fees)) : null,
    gains: slots.length ? sum(slots.map((row) => row.gains)) : null, monthlyGains: slots.length ? sum(slots.map((row) => row.monthlyGains)) : null,
    regime: rawText(run, "entry_regime"), gainRate: number(run.gain_rate), spacingRate: number(run.entry_spacing),
    health: health.healthy ? { ...health, reason: "Estado Testnet reconciliado; fundos fictícios isolados." } : health,
    status: run.status, lastCheck: run.last_reconciled_at, cycleId: run.id, slots, orders, events,
    alerts: run.last_error ? [{ code: run.last_error, severity: "ERROR", at: run.last_reconciled_at }] : [],
    openCount: result.openSlots, nextCount: result.armedSlots, plannedCount: result.plannedSlots,
    tpCount: orders.filter((row) => row.side === "SELL" && row.resident).length,
    historicalCount: result.temporalSummary.historicalCount, activeIssueCount: result.temporalSummary.activeIssueCount + result.activeErrorSlots,
    raw: { ...selected, result, ledger } };
}

function shadowAsset(data: Props, asset: "BTC" | "SOL", now: number): PremiumAsset {
  const base = emptyAsset(asset, "SHADOW"), config = data.configs.find((row) => row.asset === asset && row.execution_mode === "SHADOW");
  if (!config) return base;
  const cycles = data.cycles.filter((row) => row.config_id === config.id), cycle = cycles.find((row) => ACTIVE_CYCLES.has(row.status));
  const currentSlots = data.slots.filter((row) => row.cycle_id === cycle?.id), accounts = data.slotAccounts.filter((row) => row.config_id === config.id);
  const testCycles = new Set(cycles.filter((row) => !config.shadow_test_started_at || Date.parse(row.started_at) >= Date.parse(config.shadow_test_started_at)).map((row) => row.id));
  const operations = data.operations.filter((row) => testCycles.has(row.cycle_id));
  const accounting = summarizeV1ShadowOperations(operations.map((row) => ({ grossQuotePnl: row.gross_quote_pnl, estimatedQuoteFees: row.estimated_quote_fees, netQuotePnl: row.net_quote_pnl })));
  const monthly = (data.monthlyGoals || []).filter((row) => row.environment === "SHADOW" && row.asset === asset);
  const price = number(config.last_market_price);
  const events: PremiumEvent[] = data.events.filter((row) => testCycles.has(row.cycle_id)).map((row, index) => ({
    id: `${row.cycle_id}:${row.observed_at}:${index}`, type: row.event_type, at: row.observed_at,
    slotNumber: data.slots.find((slot) => slot.id === row.slot_id)?.slot_number ?? number(row.next_state?.slotNumber), details: row.next_state || {} }));
  const orders: PremiumOrder[] = currentSlots.flatMap((row) => {
    const open = OPEN_SHADOW.has(row.status), armed = row.status === "PENDING" && row.entry_state === "ARMED";
    const buy: PremiumOrder = { id: row.buy_client_order_id, exchangeId: null, slotNumber: row.slot_number,
      side: "BUY", purpose: row.operation_sequence > 1 ? "REENTRY" : row.slot_number === 1 ? "INITIAL" : "ENTRY",
      status: open ? "FILLED" : armed ? "ARMED" : row.status, price: number(row.average_fill_price ?? row.buy_price),
      quantity: number(row.requested_quantity), executedQuantity: number(row.executed_quantity),
      quote: number(row.executed_quantity) !== null && number(row.average_fill_price) !== null ? Number(row.executed_quantity) * Number(row.average_fill_price) : null,
      at: row.buy_triggered_at ?? row.armed_at, resident: false, raw: row };
    return [buy, ...(row.sell_client_order_id ? [{ id: row.sell_client_order_id, exchangeId: null,
      slotNumber: row.slot_number, side: "SELL", purpose: "TP", status: open ? "VIRTUAL_TP" : row.status,
      price: number(row.take_profit_price), quantity: number(row.executed_quantity), executedQuantity: null,
      quote: null, at: row.tp_triggered_at, resident: false, raw: row } satisfies PremiumOrder] : [])];
  });
  const slots = currentSlots.map((row): PremiumSlot => {
    const account = accounts.find((item) => item.slot_number === row.slot_number), goal = monthly.find((item) => item.physicalSlotNumber === row.slot_number);
    const open = OPEN_SHADOW.has(row.status), armed = row.status === "PENDING" && row.entry_state === "ARMED";
    const quantity = open ? number(row.executed_quantity) : 0, entry = number(row.average_fill_price ?? row.buy_price);
    const committed = open ? quantity === null || entry === null ? null : quantity * entry : 0;
    const reserved = armed ? number(row.requested_quantity) === null || number(row.buy_price) === null ? null : Number(row.requested_quantity) * Number(row.buy_price) : 0;
    return { number: row.slot_number, physicalId: goal?.physicalSlotId ?? `SHADOW:${config.id}:${row.slot_number}`,
      rank: number(rawField(row, "operational_rank")) ?? goal?.operationalRank ?? null,
      group: rawText(row, "post_ath_group"), groupRank: number(rawField(row, "post_ath_group_rank")),
      ...slotState(open ? "OPEN" : armed ? "NEXT_BUY" : row.missed_at ? "MISSED" : row.operation_sequence > 1 ? "REENTRY_WAITING" : "PLANNED", goal?.monthlyTargetReached, goal?.eligibleForNewEntry),
      entryPrice: entry, currentPrice: price, tpPrice: number(row.take_profit_price), quantity,
      balance: number(account?.balance_usdc), committed, reserved, realizedPnl: number(account?.net_profit_usdc),
      contributed: null, pendingContribution: 0, valueAfterPending: number(account?.balance_usdc),
      openPnl: open ? price === null || quantity === null || committed === null ? null : quantity * price - committed : 0,
      fees: number(account?.fees_usdc), gains: goal?.lifetimeGainCount ?? number(account?.gain_count),
      monthlyGains: goal?.monthlyGainCount ?? null, goal: base.goal, targetReached: goal?.monthlyTargetReached ?? false,
      eligible: goal?.eligibleForNewEntry ?? null, operationSequence: row.operation_sequence,
      orders: orders.filter((item) => item.slotNumber === row.slot_number), events: events.filter((item) => item.slotNumber === row.slot_number),
      historicalCount: 0, raw: { slot: row, account, monthly: goal, operations: operations.filter((item) => item.physical_slot_number === row.slot_number) } };
  });
  const committed = sum(slots.map((row) => row.committed)), reserved = sum(slots.map((row) => row.reserved));
  const capital = accounts.length ? sum(accounts.map((row) => number(row.balance_usdc))) : null;
  const activeIssue = Boolean(config.last_engine_error || config.grid_error || config.grid_status === "INVALID") || slots.some((row) => row.state === "MISSED");
  let accountingValid = false;
  try { accountingValid = reconcileV1PhysicalSlotAccounts(accounts, operations); } catch { /* malformed evidence remains attention */ }
  // Shadow is serviced by the five-minute market-regime cron, not the faster
  // exchange reconciler. Allow its normal cadence plus one minute of tolerance.
  const healthy = !activeIssue && Boolean(cycle) && !config.kill_switch && !config.pause_new_entries && accountingValid && config.grid_status === "VALID" && fresh(config.last_engine_at, now, 360_000);
  return { ...base, price, capital, committed: cycle ? committed : null, reserved: cycle ? reserved : null,
    exposure: cycle ? add(committed, reserved) : null, freeCapital: cycle ? difference(capital, add(committed, reserved)) : null,
    realizedPnl: accounts.length ? accounting.netProfit : null, fees: accounts.length ? accounting.estimatedFees : null,
    openPnl: cycle ? sum(slots.map((row) => row.openPnl)) : null,
    gains: accounts.length ? monthly.length === 25 ? sum(monthly.map((row) => row.lifetimeGainCount)) : sum(accounts.map((row) => number(row.gain_count))) : null,
    monthlyGains: monthly.length === 25 ? sum(monthly.map((row) => row.monthlyGainCount)) : null,
    regime: rawText(cycle, "entry_regime"), gainRate: number(cycle?.gain_rate ?? config.gain_rate), spacingRate: number(cycle?.entry_spacing ?? config.entry_spacing),
    health: { healthy, tone: activeIssue ? "error" : healthy ? "ok" : "attention",
      label: activeIssue ? "REVISAR MOTOR" : healthy ? "OPERACIONAL" : config.kill_switch ? "PROTEGIDO" : config.pause_new_entries ? "PAUSADO" : "EM ACOMPANHAMENTO",
      reason: config.last_engine_error || config.grid_error || (healthy ? "Simulação virtual consistente." : "Consulte o estado e a evidência do motor Shadow.") },
    status: cycle?.status ?? "NOT_STARTED", lastCheck: config.last_engine_at, cycleId: cycle?.id ?? null,
    slots, orders, events, alerts: config.last_engine_error ? [{ code: config.last_engine_error, severity: "ERROR", at: config.last_engine_at }] : [],
    openCount: slots.filter((row) => row.state === "OPEN").length, nextCount: slots.filter((row) => row.state === "NEXT_BUY").length,
    plannedCount: currentSlots.filter((row) => row.status === "PENDING" && row.entry_state !== "ARMED" && !row.missed_at).length,
    tpCount: currentSlots.filter((row) => OPEN_SHADOW.has(row.status) && row.take_profit_price !== null).length,
    activeIssueCount: (config.last_engine_error ? 1 : 0) + currentSlots.filter((row) => row.missed_at).length,
    raw: { config, cycle, accounts, operations } };
}

export function buildPremiumAssets(data: Props, environment: PremiumEnvironment, now = Date.now()): PremiumAsset[] {
  return (["BTC", "SOL"] as const).map((asset) => environment === "REAL" ? liveAsset(data, asset, now)
    : environment === "TESTNET" ? testnetAsset(data, asset, now) : shadowAsset(data, asset, now));
}
