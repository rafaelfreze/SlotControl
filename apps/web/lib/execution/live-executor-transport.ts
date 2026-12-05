import { createHash, randomUUID } from "node:crypto";
import { ExecutorHttpError, LiveReadUnavailable, observationFailure, retryableObservation } from "./live-read-error.ts";
import { reserveLiveObservationRetry } from "./live-observation-retry-budget.ts";

import { signedExecutorHeaders } from "./live-executor-client.ts";
import type { EngineContext } from "./operator-context.ts";
import { resolveExecutorForEngine, withExecutorShard, type ExecutorEngineResolver } from "./executor-shards-server.ts";
import { accountBudgetPermitHeaders, type AccountBudgetReservation } from "./account-order-budget-permit.ts";
import { AccountOrderNotSubmitted, signAccountOrderUnsentProof, verifyAccountOrderUnsentProof } from "./account-order-unsent-proof.ts";
import { coordinatorAuthority, coordinatorNativeHeaders } from "../coinops-coordinator/context.ts";

export type ExecutorEngineScope = Pick<EngineContext, "operator_id" | "exchange_account_id" | "trading_engine_id" | "symbol" | "quote_asset">
  & { slot_count?: unknown; config?: unknown; engine?: { slot_count?: unknown; config?: unknown } };
export type ExecutorContext = ExecutorEngineScope & { environment: "REAL"; decision_id: string; idempotency_key: string };
export function executorContext(engine: ExecutorEngineScope, decisionId: string, key: string): ExecutorContext {
  return { operator_id: engine.operator_id, exchange_account_id: engine.exchange_account_id,
    trading_engine_id: engine.trading_engine_id, environment: "REAL", symbol: engine.symbol,
    quote_asset: engine.quote_asset, decision_id: decisionId, idempotency_key: key };
}

export type LiveOrder = { orderId: string; clientOrderId: string; symbol: string;
  side: "BUY" | "SELL"; status: string; executedQuantity: number;
  cumulativeQuoteQuantity: number; price: number };
export type LiveTrade = { id: string; quantity: number; quoteQuantity: number;
  commission: number; commissionAsset: string; isBuyer: boolean; filledAt: string };
export type LiveExecutorState = ExecutorEngineScope & { symbol: string;
  balances: Array<{ asset: string; free: number; locked: number; total: number }>;
  filters: { symbol: string; baseAsset: string; quoteAsset: string; minQuantity: number;
    maxQuantity: number; quantityStep: number; minNotional: number; priceTick: number };
  price: { symbol: string; price: number; observedAt: string };
  bnb_brl_price: { symbol: string; price: number; observedAt: string } | null;
  bnb_quote_price?: { symbol: string; price: number; observedAt: string } | null;
  supports_unfilled_buy_cancel?: boolean;
  order_batch_observation_protocol?: number;
  execution_caps?: { engine: number; account: number; max_order: number };
  open_orders: Array<{ id: string; symbol: string; side: string; status: string;
    executedQuantity: number; originalQuantity?: number; price: number | null; clientOrderId: string | null }>;
  observed_at: string };

function validState(value: LiveExecutorState, engine: ExecutorEngineScope) {
  const symbol = engine.symbol;
  return value?.symbol === symbol && Array.isArray(value.balances)
    && value.filters?.symbol === symbol
    && value.filters.quoteAsset === engine.quote_asset
    && `${value.filters.baseAsset}${value.filters.quoteAsset}` === symbol
    && Number.isFinite(value.filters.quantityStep) && value.filters.quantityStep > 0
    && Number.isFinite(value.filters.minNotional) && value.filters.minNotional > 0
    && Number.isFinite(value.filters.priceTick) && value.filters.priceTick > 0
    && value.price?.symbol === symbol && Number.isFinite(value.price.price)
    && value.price.price > 0 && Number.isFinite(Date.parse(value.price.observedAt))
    && Array.isArray(value.open_orders)
    && Number.isFinite(Date.parse(value.observed_at));
}

async function request<T>(path: string, input: Record<string, unknown>, key: string,
  fetcher: typeof fetch = fetch, resolver: ExecutorEngineResolver = resolveExecutorForEngine,
  reservation?: AccountBudgetReservation): Promise<T> {
  const target = await resolver(String(input.operator_id ?? ""), String(input.exchange_account_id ?? ""), String(input.trading_engine_id ?? ""));
  const { base, secret } = target;
  const body = JSON.stringify(withExecutorShard(input, target));
  const permitScope = { operator_id: String(input.operator_id), exchange_account_id: String(input.exchange_account_id),
    trading_engine_id: String(input.trading_engine_id), executor_shard_id: target.shardId,
    environment: String(input.environment), symbol: String(input.symbol), side: String(input.side),
    clientOrderId: String(input.clientOrderId) };
  const headers = signedExecutorHeaders(secret, path, body, key);
  const { side: permitSide, ...receiptScope } = permitScope;
  void permitSide;
  const proofScope = { ...receiptScope, decision_id: String(input.decision_id), request_nonce: headers.get("x-coinops-nonce")! };
  let permit: Record<string, string>;
  try { permit = reservation ? accountBudgetPermitHeaders(secret, reservation, permitScope, body) : {}; }
  catch (error) {
    // No fetch has started. This typed, scoped receipt cannot be synthesized
    // from a timeout, remote error string or an absent Binance order.
    if (path !== "/v1/create-order" || !(error instanceof Error)
      || error.message !== "EXECUTOR_ACCOUNT_ORDER_BUDGET_PERMIT_DENIED") throw error;
    const proof = signAccountOrderUnsentProof(secret, proofScope, createHash("sha256").update(body).digest("hex"));
    throw new AccountOrderNotSubmitted(verifyAccountOrderUnsentProof(secret, proof, proofScope, body));
  }
  for (const [name, value] of Object.entries(permit)) headers.set(name, value);
  if (["/v1/create-order", "/v1/cancel-order", "/v1/admin/engine-generation-barrier", "/v1/read-generation-unsent"].includes(path))
    for (const [name, value] of Object.entries(coordinatorNativeHeaders(String(input.trading_engine_id), target.shardId)))
      headers.set(name, value);
  const response = await fetcher(`${base}${path}`, { method: "POST", cache: "no-store", redirect: "error",
    headers, body,
    signal: AbortSignal.timeout(path === "/v1/state" ? 25_000 : 35_000) });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; unsent_proof?: unknown; read_evidence?: unknown };
  if (!response.ok) {
    if (["/v1/create-order", "/v1/cancel-order"].includes(path) && payload.unsent_proof) {
      const receipt = verifyAccountOrderUnsentProof(secret, payload.unsent_proof, proofScope, body);
      if (receipt.reason === "EXECUTOR_GENERATION_AUTHORITY") {
        if (receipt.action !== (path === "/v1/create-order" ? "CREATE_ORDER" : "CANCEL_ORDER")
          || receipt.error_code !== payload.error) throw Error("EXECUTOR_UNSENT_PROOF_INVALID");
        throw new AccountOrderNotSubmitted(receipt);
      }
    }
    const rejectedBeforePost = response.status === 403
      && ["EXECUTOR_ACCOUNT_ORDER_BUDGET_PERMIT_DENIED", "EXECUTOR_QUOTE_BALANCE_INSUFFICIENT"].includes(payload.error ?? "")
      || response.status === 503 && (payload.error === "EXECUTOR_BNB_FEE_RESERVE_MISSING" && input.side === "BUY"
        || ["EXECUTOR_RATE_LIMITED_BEFORE_POST", "EXECUTOR_UNRECONCILED_OWNED_ORDER"].includes(payload.error ?? "") && ["BUY", "SELL"].includes(String(input.side)));
    if (path === "/v1/create-order" && rejectedBeforePost && payload.unsent_proof) {
      const { side, ...proofScope } = permitScope;
      void side;
      throw new AccountOrderNotSubmitted(verifyAccountOrderUnsentProof(secret, payload.unsent_proof,
        { ...proofScope, decision_id: String(input.decision_id), request_nonce: headers.get("x-coinops-nonce")! }, body));
    }
    const code = payload.error && /^EXECUTOR_[A-Z0-9_]+$/.test(payload.error)
      ? payload.error : `EXECUTOR_HTTP_${response.status}`;
    throw new ExecutorHttpError(code, response.status,
      code === "EXECUTOR_PRODUCTION_PERMISSION_READ_UNAVAILABLE" ? payload.read_evidence : undefined);
  }
  const returnedScope = path === "/v1/admin/engine-generation-barrier"
    ? (payload as Record<string, unknown>).scope as Record<string, unknown> | undefined : payload as Record<string, unknown>;
  for (const field of ["operator_id", "exchange_account_id", "trading_engine_id", "environment", "symbol", "quote_asset"])
    if (returnedScope?.[field] !== input[field]) throw new Error("EXECUTOR_RESPONSE_SCOPE_MISMATCH");
  if (path === "/v1/admin/engine-generation-barrier") {
    const ack = payload as Record<string, unknown>, authority = coordinatorAuthority();
    if (!authority || ack.protocol !== 1 || ack.settled !== true || !Number.isSafeInteger(ack.barrier_sequence)
      || Number(ack.barrier_sequence) < 1 || ack.generation !== authority.generation || ack.owner_id !== authority.owner_id
      || ack.source !== authority.source || ack.control !== authority.control
      || returnedScope?.run_id !== authority.run_id || returnedScope?.tenant_id !== authority.tenant_id
      || returnedScope?.executor_shard_id !== authority.shard_id) throw Error("COINOPS_COORDINATOR_NATIVE_ACK_REQUIRED");
  }
  if (target.shardId !== "executor-01"
    && returnedScope?.executor_shard_id !== target.shardId)
    throw new Error("EXECUTOR_RESPONSE_SHARD_MISMATCH");
  if (path === "/v1/prove-unsent-order") {
    const value = payload as T & { order?: unknown; unsent_proof?: unknown };
    if (value.order !== null) throw new Error("COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN");
    throw new AccountOrderNotSubmitted(verifyAccountOrderUnsentProof(secret, value.unsent_proof, proofScope, body));
  }
  if (path === "/v1/read-generation-unsent") {
    const value = payload as T & { origin_body_sha256?: string; unsent_proof?: unknown };
    const receipt = verifyAccountOrderUnsentProof(secret, value.unsent_proof, proofScope, body);
    const authority = coordinatorAuthority();
    if (!authority || receipt.reason !== "EXECUTOR_GENERATION_AUTHORITY" || receipt.action !== input.origin_action
      || receipt.origin_decision_id !== input.origin_decision_id || receipt.origin_run_id !== authority.run_id
      || receipt.origin_body_sha256 !== value.origin_body_sha256 || !/^[a-f0-9]{64}$/.test(value.origin_body_sha256 ?? ""))
      throw Error("EXECUTOR_UNSENT_PROOF_INVALID");
    throw new AccountOrderNotSubmitted(receipt);
  }
  return payload;
}

/** Attests durable absence with fencing and exact Binance GET. Never POSTs an order. */
export async function proveLiveExecutorUnsentOrder(engine: ExecutorEngineScope, clientOrderId: string,
  decisionId: string, dispatchedAt: string, fetcher?: typeof fetch, resolver?: ExecutorEngineResolver,
  side: "BUY" | "SELL" = "BUY") {
  return request<never>("/v1/prove-unsent-order", { ...executorContext(engine, decisionId, clientOrderId),
    clientOrderId, dispatched_at: dispatchedAt, side, purpose: side === "BUY" ? "ENTRY" : "TP" }, clientOrderId, fetcher, resolver);
}

/** Read an immutable native rejection after its response was lost. An absent
 * record is NOT proof of non-submission. The executor verifies the original
 * HMAC evidence, journal, ownership and a fresh Binance observation under the
 * current generation before issuing a new receipt. Never retries trading. */
export async function readLiveGenerationUnsentOrder(engine: ExecutorEngineScope, clientOrderId: string,
  decisionId: string, action: "CREATE_ORDER" | "CANCEL_ORDER" = "CREATE_ORDER",
  fetcher?: typeof fetch, resolver?: ExecutorEngineResolver) {
  const requestId = randomUUID(), key = `GENERATION_UNSENT:${requestId}`;
  return request<never>("/v1/read-generation-unsent", { ...executorContext(engine, decisionId, key),
    request_id: requestId, clientOrderId, origin_action: action, origin_decision_id: decisionId }, key, fetcher, resolver);
}

const readKey = () => `COINOPS:REAL:READ:${randomUUID()}`;
/** Metadata handoff only. Native verifies the restricted control-plane proof,
 * drains old writes, fsyncs its generation and ACKs PostgreSQL itself. */
export async function installLiveCoordinatorBarrier(engine: ExecutorEngineScope,
  fetcher: typeof fetch = fetch, resolver: ExecutorEngineResolver = resolveExecutorForEngine) {
  const requestId = randomUUID(), key = `GENERATION_BARRIER:${requestId}`;
  return request("/v1/admin/engine-generation-barrier", { ...executorContext(engine, requestId, key), request_id: requestId }, key, fetcher, resolver);
}
async function readWithRetry<T>(path: "/v1/health" | "/v1/state" | "/v1/query-order" | "/v1/trades" | "/v1/observe-order",
  input: (key: string) => Record<string, unknown>, engine: ExecutorEngineScope, fetcher: typeof fetch = fetch,
  resolver: ExecutorEngineResolver = resolveExecutorForEngine): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const key = readKey();
      return await request<T>(path, input(key), key, fetcher, resolver);
    } catch (error) {
      // The authenticated endpoint is observation-only. Do NOT burst retries
      // against a rate-limited IP; checkpoint and wait for the normal worker.
      // Create/cancel requests never pass through this boundary.
      if (error instanceof ExecutorHttpError && error.message === "EXECUTOR_BINANCE_RATE_LIMITED" && error.status === 503)
        throw new LiveReadUnavailable(error.message, path, attempt + 1, error.status);
      if (!retryableObservation(error)) throw error;
      if (attempt === 3 || !reserveLiveObservationRetry(engine))
        throw observationFailure(error, path, attempt + 1);
      // Rolling executor restarts may interrupt a GET. Retry observations only;
      // create/cancel requests must still resolve through persisted ownership.
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw new Error("EXECUTOR_READ_UNAVAILABLE");
}
export async function readLiveExecutorHealth(engine: ExecutorEngineScope, fetcher?: typeof fetch,
  resolver?: ExecutorEngineResolver) {
  // A single failed observation (e.g. transient Binance read/egress timeout) must not
  // irreversibly kill-switch an otherwise protected engine. Only GET-equivalent reads retry.
  return readWithRetry<import("./live-executor-health").LiveExecutorHealth>("/v1/health",
    (key) => executorContext(engine, key, key), engine, fetcher, resolver);
}
export async function readLiveExecutorState(engine: ExecutorEngineScope, fetcher?: typeof fetch,
  resolver?: ExecutorEngineResolver) {
  // Retry only an observation. Never retry create/cancel after an uncertain result.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const state = await readWithRetry<LiveExecutorState>("/v1/state",
        (key) => executorContext(engine, key, key), engine, fetcher, resolver);
      if (!validState(state, engine)) throw new Error("EXECUTOR_STATE_INVALID");
      return state;
    } catch (error) {
      if (attempt === 0 && error instanceof Error && error.message === "EXECUTOR_STATE_INVALID"
        && reserveLiveObservationRetry(engine)) continue;
      throw error;
    }
  }
  throw new Error("EXECUTOR_STATE_INVALID");
}
export function readLegacyProductionReconciliation(engine: ExecutorEngineScope, fetcher?: typeof fetch,
  resolver?: ExecutorEngineResolver) {
  const key = readKey();
  return request<{
    capabilities: { readEnabled: boolean; tradingEnabled: boolean;
      withdrawalsEnabled: boolean; ipRestricted: boolean | null };
    account: { balances: Array<{ asset: string; free: number; locked: number; total: number }> };
    filters: Record<"BTCUSDT" | "SOLUSDT", unknown>;
    prices: Record<"BTCUSDT" | "SOLUSDT", unknown>;
    orders: import("./types").ExchangeOrder[];
    trades: import("./types").ExchangeTrade[];
  }>("/v1/reconciliation", { scope: "COINOPS_SHADOW_READ_ONLY", ...executorContext(engine, key, key) }, key, fetcher, resolver);
}
export async function readLiveExecutorOrder(engine: ExecutorEngineScope, clientOrderId: string,
  orderId?: string | null, fetcher?: typeof fetch, resolver?: ExecutorEngineResolver) {
  for (let confirmation = 0; ; confirmation++) {
    const result = await readWithRetry<{ order: LiveOrder | null }>("/v1/query-order",
      (key) => ({ ...executorContext(engine, key, key), clientOrderId, orderId: orderId ?? null }), engine, fetcher, resolver);
    if (result.order || !orderId || confirmation === 2) return result;
    // Successful absence is still an inconclusive acknowledged order, not a
    // transient network error. Exhaustion returns that fact to fail closed.
    if (!reserveLiveObservationRetry(engine)) return result;
    // Confirm temporary invisibility only for an already acknowledged exact ID.
    // Persistent absence still reaches the existing fail-closed ownership gate.
    await new Promise(resolve => setTimeout(resolve, 250 * (confirmation + 1)));
  }
}

export type LiveOrderBatchObservation = Readonly<{ clientOrderId: string; orderId: string;
  order: Readonly<LiveOrder> | null; observed_at: string }>;
export type LiveOrderBatch = Readonly<{ scope_key: string; observations: readonly LiveOrderBatchObservation[] }>;
export const liveOrderBatchScope = (engine: ExecutorEngineScope & { id?: string }) => JSON.stringify([
  engine.operator_id, engine.exchange_account_id, engine.trading_engine_id, "REAL", engine.symbol,
  engine.quote_asset, engine.id ?? null]);

/** One authenticated, GET-equivalent batch. A failed prefix is never returned
 * or immediately replayed: yield to the normal worker instead of amplifying
 * Binance pressure by retrying the entire batch. No balance, trade or absence
 * from this response authorizes a mutation. */
export async function readLiveExecutorOrderBatch(engine: ExecutorEngineScope,
  orders: readonly { clientOrderId: string; orderId: string }[], fetcher?: typeof fetch,
  resolver?: ExecutorEngineResolver): Promise<LiveOrderBatch> {
  if (orders.length < 1 || orders.length > 25
    || new Set(orders.map(item => item.clientOrderId)).size !== orders.length
    || new Set(orders.map(item => item.orderId)).size !== orders.length
    || orders.some(item => !item.clientOrderId || !/^\d+$/.test(item.orderId)))
    throw new Error("EXECUTOR_ORDER_BATCH_INVALID");
  const key = readKey();
  let result: { order_batch_observation_protocol: number; observations: LiveOrderBatchObservation[] };
  try {
    result = await request("/v1/query-orders", { ...executorContext(engine, key, key), orders }, key, fetcher, resolver);
  } catch (error) {
    if (error instanceof ExecutorHttpError && error.message === "EXECUTOR_BINANCE_RATE_LIMITED"
      || retryableObservation(error)) throw observationFailure(error, "/v1/query-orders", 1);
    throw error;
  }
  if (result.order_batch_observation_protocol !== 1 || !Array.isArray(result.observations)
    || result.observations.length !== orders.length) throw new Error("EXECUTOR_ORDER_BATCH_RESPONSE_INVALID");
  const observations = result.observations.map((item, index) => {
    const expected = orders[index], order = item?.order;
    if (!item || item.clientOrderId !== expected.clientOrderId || item.orderId !== expected.orderId
      || typeof item.observed_at !== "string" || !Number.isFinite(Date.parse(item.observed_at))
      || order !== null && (!order || order.clientOrderId !== expected.clientOrderId
        || order.orderId !== expected.orderId || order.symbol !== engine.symbol
        || !["BUY", "SELL"].includes(order.side)
        || !["NEW", "PARTIALLY_FILLED", "FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"].includes(order.status)
        || ![order.price, order.executedQuantity, order.cumulativeQuoteQuantity].every(n => Number.isFinite(n) && n >= 0)
        || order.executedQuantity === 0 && order.cumulativeQuoteQuantity !== 0
        || order.executedQuantity > 0 && order.cumulativeQuoteQuantity <= 0
        || order.status === "NEW" && order.executedQuantity !== 0
        || ["FILLED", "PARTIALLY_FILLED"].includes(order.status) && order.executedQuantity <= 0))
      throw new Error("EXECUTOR_ORDER_BATCH_RESPONSE_INVALID");
    return Object.freeze({ ...item, order: order === null ? null : Object.freeze({ ...order }) });
  });
  return Object.freeze({ scope_key: liveOrderBatchScope(engine), observations: Object.freeze(observations) });
}
export async function readLiveExecutorTrades(engine: ExecutorEngineScope, clientOrderId: string,
  orderId: string, fetcher?: typeof fetch, resolver?: ExecutorEngineResolver) {
  for (let attempt = 1; ; attempt++) {
    const result = await readWithRetry<{ order: LiveOrder | null; trades: LiveTrade[] | null }>("/v1/trades",
      (key) => ({ ...executorContext(engine, key, key), clientOrderId, orderId }), engine, fetcher, resolver);
    if (result.order === null) return result;
    const quality = orderObservationQuality(result, engine, clientOrderId, orderId);
    if (quality === "COMPLETE") return result;
    if (quality === "INVALID") throw new Error("COINOPS_LIVE_ORDER_TRADES_RESPONSE_INVALID");
    // Binance publishes order totals and trades separately. Confirm the same
    // order once before handing its fills to the financial ledger RPC.
    if (attempt === 2 || !reserveLiveObservationRetry(engine))
      throw new LiveReadUnavailable("COINOPS_LIVE_TRADE_SNAPSHOT_INCOMPLETE", "/v1/trades", attempt, 200);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/** One fresh engine-scoped read of a coherent order/fill snapshot. Only a
 * certified large-engine caller selects this versioned executor capability;
 * this helper never submits/cancels, caches financial state or falls back to
 * another shard. A missing ACK remains missing, never a zero-fill proof. */
export async function readLiveExecutorOrderObservation(engine: ExecutorEngineScope, clientOrderId: string,
  orderId?: string | null, fetcher?: typeof fetch, resolver?: ExecutorEngineResolver) {
  for (let confirmation = 0; ; confirmation++) {
    const result = await readWithRetry<{ order: LiveOrder | null; trades: LiveTrade[] | null }>("/v1/observe-order",
      (key) => ({ ...executorContext(engine, key, key), clientOrderId, orderId: orderId ?? null }), engine, fetcher, resolver);
    if (result.order === null ? result.trades !== null : orderObservationQuality(result, engine, clientOrderId, orderId) !== "COMPLETE")
      throw new Error("EXECUTOR_ORDER_OBSERVATION_RESPONSE_INVALID");
    if (result.order || !orderId || confirmation === 2) return result;
    if (!reserveLiveObservationRetry(engine)) return result;
    await new Promise(resolve => setTimeout(resolve, 250 * (confirmation + 1)));
  }
}

function orderObservationQuality(value: { order: LiveOrder | null; trades: LiveTrade[] | null },
  engine: ExecutorEngineScope, clientOrderId: string, orderId?: string | null) {
  const order = value.order, trades = value.trades;
  if (!order || order.clientOrderId !== clientOrderId || order.symbol !== engine.symbol
    || typeof order.orderId !== "string" || !/^\d+$/.test(order.orderId) || orderId && order.orderId !== orderId
    || !["BUY", "SELL"].includes(order.side)
    || !["NEW", "PARTIALLY_FILLED", "FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"].includes(order.status)
    || ![order.executedQuantity, order.cumulativeQuoteQuantity, order.price].every(value => Number.isFinite(value) && value >= 0)
    || order.executedQuantity === 0 && order.cumulativeQuoteQuantity !== 0
    || order.executedQuantity > 0 && order.cumulativeQuoteQuantity <= 0
    || order.status === "NEW" && order.executedQuantity !== 0
    || ["PARTIALLY_FILLED", "FILLED"].includes(order.status) && order.executedQuantity <= 0
    || !Array.isArray(trades) || trades.length >= 1000) return "INVALID";
  const seen = new Set<string>();
  let quantity = 0, quote = 0;
  for (const trade of trades) {
    if (!trade || typeof trade.id !== "string" || !/^\d+$/.test(trade.id) || seen.has(trade.id)
      || !Number.isFinite(trade.quantity) || trade.quantity <= 0
      || !Number.isFinite(trade.quoteQuantity) || trade.quoteQuantity <= 0
      || !Number.isFinite(trade.commission) || trade.commission < 0
      || typeof trade.commissionAsset !== "string" || !trade.commissionAsset
      || trade.isBuyer !== (order.side === "BUY") || typeof trade.filledAt !== "string"
      || !Number.isFinite(Date.parse(trade.filledAt))) return "INVALID";
    seen.add(trade.id); quantity += trade.quantity; quote += trade.quoteQuantity;
  }
  if (!Number.isFinite(quantity) || !Number.isFinite(quote)) return "INVALID";
  const qtyDelta = quantity - order.executedQuantity;
  const quoteDelta = quote - order.cumulativeQuoteQuantity;
  if (Math.abs(qtyDelta) <= 1e-12 && Math.abs(quoteDelta) <= 1e-8) return "COMPLETE";
  return qtyDelta > 1e-12 && quoteDelta < -1e-8 || qtyDelta < -1e-12 && quoteDelta > 1e-8
    ? "INVALID" : "INCOMPLETE";
}
export async function createLiveExecutorOrder(input: Record<string, unknown> & { clientOrderId: string }, engine: ExecutorEngineScope,
  decisionId: string,
  fetcher?: typeof fetch, resolver?: ExecutorEngineResolver, reservation?: AccountBudgetReservation) {
  return request<{ order: LiveOrder; replayed: boolean }>("/v1/create-order", { ...input, ...executorContext(engine, decisionId, input.clientOrderId) },
    input.clientOrderId, fetcher, resolver, reservation);
}
export async function cancelLiveExecutorOrder(input: { symbol: string;
  clientOrderId: string; orderId: string; onlyUnfilled?: boolean }, engine: ExecutorEngineScope, fetcher?: typeof fetch,
  resolver?: ExecutorEngineResolver) {
  const key = `${input.onlyUnfilled === true ? "CANCEL_UNFILLED" : "CANCEL"}:${input.clientOrderId}`;
  return request<{ order: LiveOrder; replayed: boolean }>("/v1/cancel-order", { ...input,
    ...executorContext(engine, key, key) }, key, fetcher, resolver);
}
