import { createHmac } from "node:crypto";
import { ENTRY_MARKET_POLICY } from "../../web/lib/execution/strategy-engine.ts";
import { PARTIAL_ENTRY_RECOVERY_POLICY } from "../../web/lib/execution/partial-entry-recovery.ts";

import { BinanceReadOnlyError, BinanceSpotAdapter } from "../../web/lib/execution/binance-spot-adapter.ts";
import { ExecutorRejection, ExecutorPreDispatchRejection } from "./security.mjs";
import { EXECUTOR_CAPS } from "./preparation.mjs";
import { getProductionRestrictedSpotStatus, observeProductionRestrictedSpotStatus } from "./binance-readonly.mjs";
import { assertEngineOrder, engineOrderPrefix } from "./account-registry.mjs";

const BASE = "https://api.binance.com";
const OWNED_ID = /^COR1-(BTC|SOL)-([1-9]|1[0-9]|2[0-5])-([1-9][0-9]*)-(BUY|SELL)-[a-f0-9]{14}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,12})?$/;
const ACTIVE = new Set(["NEW", "PARTIALLY_FILLED"]);
const TERMINAL = new Set(["FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"]);

/** Facts that safely end an ONLY_NEW cancellation attempt. A fill is returned
 * for reconciliation, never represented as a successful zero-fill cancel. */
export function unfilledCancelResolved(order) {
  return Boolean(order && (TERMINAL.has(order.status)
    || order.status === "PARTIALLY_FILLED" && order.executedQuantity > 0));
}

function positive(value) { return typeof value === "number" && Number.isFinite(value) && value > 0; }
function exactStep(value, step) { return Math.abs(value / step - Math.round(value / step)) < 1e-7; }
function ownedId(symbol, clientOrderId, side) {
  const match = OWNED_ID.exec(clientOrderId ?? "");
  if (!match || symbol !== `${match[1]}BRL` || (side && match[4] !== side))
    throw new ExecutorRejection("EXECUTOR_ORDER_NOT_OWNED", 403);
  return match;
}
function normalizeOrder(payload, clientOrderId, engine = null) {
  if (!payload || payload.clientOrderId !== clientOrderId || !/^\d+$/.test(String(payload.orderId))
    || !(engine ? payload.symbol === engine.symbol : ["BTCBRL", "SOLBRL"].includes(payload.symbol)) || !["BUY", "SELL"].includes(payload.side)
    || typeof payload.status !== "string") throw new ExecutorRejection("EXECUTOR_ORDER_RESPONSE_INVALID", 503);
  if (engine) assertEngineOrder(engine, payload.symbol, clientOrderId, payload.side);
  else ownedId(payload.symbol, clientOrderId, payload.side);
  const executedQuantity = Number(payload.executedQty ?? 0);
  const cumulativeQuoteQuantity = Number(payload.cummulativeQuoteQty ?? 0);
  const price = Number(payload.price ?? 0);
  if (![executedQuantity, cumulativeQuoteQuantity, price].every((value) => Number.isFinite(value) && value >= 0))
    throw new ExecutorRejection("EXECUTOR_ORDER_RESPONSE_INVALID", 503);
  return { orderId: String(payload.orderId), clientOrderId, symbol: payload.symbol,
    side: payload.side, status: payload.status, executedQuantity, cumulativeQuoteQuantity, price };
}

/** Production transport exists only on the fixed-IP VPS. It never accepts an
 * exchange host, asset, or client order namespace from arbitrary callers. */
export class BinanceLiveTransport {
  constructor({ apiKey, apiSecret, fetcher = fetch, now = Date.now, engine = null, ownershipEvidence = null,
    requireSelfTradePrevention = false, beforeOrderSubmit = null,
    beforeFinancialDispatch = null, assertFinancialDispatch = null }) {
    if (!apiKey || !apiSecret) throw new ExecutorRejection("EXECUTOR_BINANCE_CREDENTIALS_MISSING", 503);
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.fetcher = fetcher;
    this.now = now;
    this.reads = new BinanceSpotAdapter({ apiKey, apiSecret }, { fetcher, now, maxReadRetries: 0 });
    this.offset = null;
    this.engine = engine;
    this.ownershipEvidence = ownershipEvidence;
    // This requirement is installed server-side, never accepted from an order
    // payload. Both old and new engines must be certified before sharing a pair.
    this.requireSelfTradePrevention = requireSelfTradePrevention;
    this.beforeOrderSubmit = beforeOrderSubmit;
    this.beforeFinancialDispatch = beforeFinancialDispatch;
    this.assertFinancialDispatch = assertFinancialDispatch;
    this.orderPostAttempted = false;
    this.orderMutationAttempted = false;
    this.observedOrderIdentities = new Map();
  }

  ownership(symbol, id, side) {
    if (this.engine) {
      const owned = assertEngineOrder(this.engine, symbol, id, side);
      return [id, this.engine.base_asset, owned.slot, null, owned.side];
    }
    return ownedId(symbol, id, side);
  }

  async signed(method, path, fields = {}) {
    if (this.offset === null) this.offset = (await this.reads.getServerTime()) - this.now();
    const financial = (method === "POST" || method === "DELETE") && path === "/api/v3/order";
    if (financial && this.beforeFinancialDispatch) await this.beforeFinancialDispatch();
    const params = new URLSearchParams({ ...fields, recvWindow: "5000", timestamp: String(this.now() + this.offset) });
    params.set("signature", createHmac("sha256", this.apiSecret).update(params.toString()).digest("hex"));
    // Final synchronous gate AFTER all clock reads and immediately before
    // fetch. A fenced old request cannot wake up and POST after attestation.
    if (method === "POST" && path === "/api/v3/order") {
      if (this.beforeOrderSubmit) this.beforeOrderSubmit();
    }
    if (financial && this.assertFinancialDispatch) this.assertFinancialDispatch();
    if (financial) this.orderMutationAttempted = true;
    if (method === "POST" && path === "/api/v3/order") this.orderPostAttempted = true;
    let response;
    try {
      response = await this.fetcher(`${BASE}${path}${method === "GET" ? `?${params}` : ""}`, {
        method, cache: "no-store", signal: AbortSignal.timeout(8000),
        headers: { accept: "application/json", "X-MBX-APIKEY": this.apiKey,
          ...(method === "GET" ? {} : { "content-type": "application/x-www-form-urlencoded" }) },
        ...(method === "GET" ? {} : { body: params.toString() }),
      });
    } catch { throw new ExecutorRejection("EXECUTOR_BINANCE_RESULT_UNKNOWN", 503); }
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, code: body?.code, body };
  }

  async safetySnapshot(symbol) {
    if (this.engine ? symbol !== this.engine.symbol : symbol !== "BTCBRL" && symbol !== "SOLBRL")
      throw new ExecutorRejection("EXECUTOR_SYMBOL_DENIED", 403);
    // Retry only a complete GET snapshot after a transient read failure. A
    // partially observed snapshot is never reused for an order decision.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const accountRead = this.reads.getAccount();
        const [permission, account, filters, price, openOrders, bnbBrlPrice] = await Promise.all([
          accountRead.then((account) => observeProductionRestrictedSpotStatus({ apiKey: this.apiKey,
            apiSecret: this.apiSecret, fetcher: this.fetcher, account })),
          accountRead, this.reads.getSymbolInfo(symbol), this.reads.getMarketPrice(symbol),
          this.reads.getOpenOrders(symbol),
          this.reads.getMarketPrice(`BNB${this.engine?.quote_asset ?? "BRL"}`).catch(() => null),
        ]);
        if (permission.status === "RATE_LIMITED")
          throw new ExecutorRejection("EXECUTOR_BINANCE_RATE_LIMITED", 503);
        if (permission.status === "READ_UNAVAILABLE") {
          if (attempt === 0) continue;
          const error = new ExecutorRejection("EXECUTOR_PRODUCTION_PERMISSION_READ_UNAVAILABLE", 503);
          error.readEvidence = permission.readEvidence;
          throw error;
        }
        if (permission.status !== "SPOT_RESTRICTED" || !account.canTrade)
          throw new ExecutorRejection("EXECUTOR_PRODUCTION_PERMISSION_DENIED", 503);
        if (this.engine && (filters.baseAsset !== this.engine.base_asset || filters.quoteAsset !== this.engine.quote_asset))
          throw new ExecutorRejection("EXECUTOR_MARKET_IDENTITY_MISMATCH", 503);
        return { account, filters, price, openOrders, bnbBrlPrice };
      } catch (error) {
        if (attempt === 0 && error instanceof BinanceReadOnlyError && error.retryable
          && error.code !== "BINANCE_RATE_LIMITED") continue;
        throw error;
      }
    }
    throw new ExecutorRejection("EXECUTOR_PRODUCTION_PERMISSION_DENIED", 503);
  }

  /** Existing Shadow-vs-Production audit reads through the whitelisted IPv4.
   * Manual BTCUSDT/SOLUSDT orders are observed only; this path has no writes. */
  async legacyReconciliationSnapshot() {
    const [permission, account, capabilities, btcInfo, solInfo, btcPrice, solPrice,
      btcOrders, solOrders, btcTrades, solTrades] = await Promise.all([
      getProductionRestrictedSpotStatus({ apiKey: this.apiKey, apiSecret: this.apiSecret, fetcher: this.fetcher }),
      this.reads.getAccount(), this.reads.getCapabilities(),
      this.reads.getSymbolInfo("BTCUSDT"), this.reads.getSymbolInfo("SOLUSDT"),
      this.reads.getMarketPrice("BTCUSDT"), this.reads.getMarketPrice("SOLUSDT"),
      this.reads.getOpenOrders("BTCUSDT"), this.reads.getOpenOrders("SOLUSDT"),
      this.reads.getTrades("BTCUSDT"), this.reads.getTrades("SOLUSDT"),
    ]);
    if (permission !== "SPOT_RESTRICTED" || !account.canTrade || !capabilities.ipRestricted
      || capabilities.withdrawalsEnabled)
      throw new ExecutorRejection("EXECUTOR_PRODUCTION_PERMISSION_DENIED", 503);
    return { capabilities, account, filters: { BTCUSDT: btcInfo, SOLUSDT: solInfo },
      prices: { BTCUSDT: btcPrice, SOLUSDT: solPrice },
      orders: [...btcOrders, ...solOrders], trades: [...btcTrades, ...solTrades] };
  }

  async queryOrder(symbol, clientOrderId, expectedOrderId = null) {
    this.ownership(symbol, clientOrderId);
    const params = expectedOrderId
      ? { symbol, orderId: String(expectedOrderId) }
      : { symbol, origClientOrderId: clientOrderId };
    if (expectedOrderId && !/^\d+$/.test(String(expectedOrderId)))
      throw new ExecutorRejection("EXECUTOR_ORDER_ID_INVALID", 400);
    const response = await this.signed("GET", "/api/v3/order", params);
    if (response.code === -2013) return null;
    if (response.status === 429 || response.status === 418 || response.code === -1003)
      throw new ExecutorRejection("EXECUTOR_BINANCE_RATE_LIMITED", 503);
    if (!response.ok) throw new ExecutorRejection("EXECUTOR_ORDER_QUERY_FAILED", 503);
    const body = response.body;
    if (body.symbol !== symbol || !expectedOrderId && body.clientOrderId !== clientOrderId)
      throw new ExecutorRejection("EXECUTOR_ORDER_IDENTITY_MISMATCH", 503);
    if (expectedOrderId && String(body.orderId) !== String(expectedOrderId))
      throw new ExecutorRejection("EXECUTOR_ORDER_IDENTITY_MISMATCH", 503);
    // Binance may replace the client ID when cancelling. CANCELED alone is
    // not ownership evidence: another engine/account can have that order ID.
    if (body.clientOrderId !== clientOrderId && !(body.status === "CANCELED" && expectedOrderId
      && (body.origClientOrderId === clientOrderId
        || this.observedOrderIdentities.get(clientOrderId) === `${symbol}:${expectedOrderId}:${body.side}`
        || await this.ownershipEvidence?.verify({ symbol, clientOrderId, orderId: String(expectedOrderId), side: body.side }))))
      throw new ExecutorRejection("EXECUTOR_ORDER_IDENTITY_MISMATCH", 503);
    const order = normalizeOrder({ ...body, clientOrderId }, clientOrderId, this.engine);
    this.observedOrderIdentities.set(clientOrderId, `${symbol}:${order.orderId}:${order.side}`);
    await this.ownershipEvidence?.record(order);
    return order;
  }

  /** Bounded GET-only observations, never an atomic exchange snapshot. All
   * identities are checked before the first read; a partial failure returns
   * no usable prefix. The clock offset alone is shared within this request. */
  async queryOwnedOrderBatch(symbol, orders) {
    if (!Array.isArray(orders) || orders.length < 1 || orders.length > 25)
      throw new ExecutorRejection("EXECUTOR_ORDER_BATCH_INVALID", 400);
    const clients = new Set(), ids = new Set();
    for (const item of orders) {
      if (!item || typeof item.clientOrderId !== "string" || typeof item.orderId !== "string"
        || !/^\d+$/.test(item.orderId) || clients.has(item.clientOrderId) || ids.has(item.orderId))
        throw new ExecutorRejection("EXECUTOR_ORDER_BATCH_INVALID", 400);
      this.ownership(symbol, item.clientOrderId);
      clients.add(item.clientOrderId); ids.add(item.orderId);
    }
    const started = this.now(), observations = [];
    for (const item of orders) {
      // Leave transport time below the 35s authenticated caller deadline.
      if (this.now() - started >= 20_000)
        throw new ExecutorRejection("EXECUTOR_ORDER_BATCH_INCOMPLETE", 503);
      const order = await this.queryOrder(symbol, item.clientOrderId, item.orderId);
      observations.push({ clientOrderId: item.clientOrderId, orderId: item.orderId,
        order, observed_at: new Date(this.now()).toISOString() });
    }
    return { order_batch_observation_protocol: 1, observations };
  }

  async ownedTrades(symbol, clientOrderId, orderId) {
    const owned = await this.queryOrder(symbol, clientOrderId, orderId);
    if (!owned || owned.orderId !== String(orderId)) throw new ExecutorRejection("EXECUTOR_ORDER_NOT_FOUND", 503);
    return this.#tradesForObservedOrder(symbol, owned);
  }

  /** Fresh engine-owned order and its exact fills in one read-only context.
   * Binance does not provide a transaction across these endpoints: require
   * matching totals, confirming once if a fill raced the first observation.
   * No snapshot, absence, or successful GET authorizes a financial dispatch. */
  async observeOwnedOrder(symbol, clientOrderId, orderId = null) {
    const observed = await this.queryOrder(symbol, clientOrderId, orderId);
    if (!observed) return { order: null, trades: null };
    const valid = (order) => {
      if (!ACTIVE.has(order.status) && !TERMINAL.has(order.status)
        || order.executedQuantity === 0 && order.cumulativeQuoteQuantity !== 0
        || order.executedQuantity > 0 && order.cumulativeQuoteQuantity <= 0
        || order.status === "NEW" && order.executedQuantity !== 0
        || ["PARTIALLY_FILLED", "FILLED"].includes(order.status) && order.executedQuantity <= 0)
        throw new ExecutorRejection("EXECUTOR_ORDER_RESPONSE_INVALID", 503);
    };
    valid(observed);
    // The existing unchanged-unfilled resident shortcut already trusts this
    // exact fresh order observation. No trade history exists for zero fills.
    if (observed.executedQuantity === 0) return { order: observed, trades: [] };
    const trades = await this.#tradesForObservedOrder(symbol, observed);
    const quantity = trades.reduce((sum, trade) => sum + trade.quantity, 0);
    const quote = trades.reduce((sum, trade) => sum + trade.quoteQuantity, 0);
    if (!Number.isFinite(quantity) || !Number.isFinite(quote))
      throw new ExecutorRejection("EXECUTOR_TRADE_INVALID", 503);
    const agrees = (order) => Math.abs(quantity - order.executedQuantity) <= 1e-12
      && Math.abs(quote - order.cumulativeQuoteQuantity) <= 1e-8;
    if (agrees(observed)) return { order: observed, trades };
    const confirmed = await this.queryOrder(symbol, clientOrderId, observed.orderId);
    if (!confirmed) throw new ExecutorRejection("EXECUTOR_ORDER_OBSERVATION_INCOMPLETE", 503);
    valid(confirmed);
    if (confirmed.executedQuantity < observed.executedQuantity
      || confirmed.cumulativeQuoteQuantity < observed.cumulativeQuoteQuantity
      || TERMINAL.has(observed.status) && confirmed.status !== observed.status)
      throw new ExecutorRejection("EXECUTOR_ORDER_RESPONSE_INVALID", 503);
    if (!agrees(confirmed)) throw new ExecutorRejection("EXECUTOR_ORDER_OBSERVATION_INCOMPLETE", 503);
    return { order: confirmed, trades };
  }

  async #tradesForObservedOrder(symbol, owned) {
    const orderId = owned.orderId;
    // REST myTrades accepts symbol+orderId, but not orderId+fromId. An order
    // with 1000 fills is deliberately held for manual reconciliation rather
    // than silently accepting an incomplete page.
    const response = await this.signed("GET", "/api/v3/myTrades", {
      symbol, orderId: String(orderId), limit: "1000" });
    if (!response.ok || !Array.isArray(response.body)) throw new ExecutorRejection("EXECUTOR_TRADES_QUERY_FAILED", 503);
    if (response.body.length >= 1000) throw new ExecutorRejection("EXECUTOR_TRADES_PAGE_LIMIT", 503);
    const trades = new Map();
    for (const trade of response.body) {
        const id = String(trade.id), quantity = Number(trade.qty), quoteQuantity = Number(trade.quoteQty), commission = Number(trade.commission);
        if (String(trade.orderId) !== String(orderId) || !/^\d+$/.test(id) || !positive(quantity)
          || !positive(quoteQuantity) || !Number.isFinite(commission) || commission < 0
          || typeof trade.commissionAsset !== "string" || !trade.commissionAsset
          || trade.isBuyer !== (owned.side === "BUY") || !Number.isFinite(Number(trade.time)))
          throw new ExecutorRejection("EXECUTOR_TRADE_INVALID", 503);
        const row = { id, quantity, quoteQuantity, commission, commissionAsset: trade.commissionAsset,
          isBuyer: trade.isBuyer, filledAt: new Date(Number(trade.time)).toISOString() };
        if (trades.has(id) && JSON.stringify(trades.get(id)) !== JSON.stringify(row))
          throw new ExecutorRejection("EXECUTOR_TRADE_ID_COLLISION", 503);
        trades.set(id, row);
    }
    return [...trades.values()];
  }

  async testOrderPermission(symbol, quoteOrderQty) {
    if (!positive(quoteOrderQty) || quoteOrderQty > EXECUTOR_CAPS[symbol.slice(0, -3)]?.orderBrl)
      throw new ExecutorRejection("EXECUTOR_HARD_CAP_DENIED", 403);
    const response = await this.signed("POST", "/api/v3/order/test", {
      symbol, side: "BUY", type: "MARKET", quoteOrderQty: String(quoteOrderQty) });
    if (!response.ok) throw new ExecutorRejection("EXECUTOR_SPOT_TRADE_PERMISSION_DENIED", 503);
    return true;
  }

  /** Query-first, one dispatch only. A lost outcome stays unknown until the
   * exact client ID is observed; callers must never submit a second ID. */
  async createOwnedOrder(input, { allowCreate, tradingEnabled, killSwitch }) {
    try { return await this.#createOwnedOrder(input, { allowCreate, tradingEnabled, killSwitch }); }
    catch (error) {
      // Only this invocation's synchronous POST barrier proves non-submission.
      // A rate limit after POST (including confirmation reads) stays ambiguous.
      if (!this.orderPostAttempted && (error instanceof ExecutorRejection && error.code === "EXECUTOR_BINANCE_RATE_LIMITED"
        || error instanceof BinanceReadOnlyError && error.code === "BINANCE_RATE_LIMITED"))
        throw new ExecutorPreDispatchRejection("EXECUTOR_RATE_LIMITED_BEFORE_POST", 503);
      throw error;
    }
  }

  async #createOwnedOrder(input, { allowCreate, tradingEnabled, killSwitch }) {
    const { symbol, clientOrderId, side, purpose } = input;
    const match = this.ownership(symbol, clientOrderId, side);
    const marketEntry = side === "BUY" && purpose === "ENTRY" && input.type === "MARKET"
      && input.entryMarketPolicy === ENTRY_MARKET_POLICY && positive(Number(input.entryReferencePrice))
      && Number.isInteger(input.entrySlotNumber) && input.entrySlotNumber === Number(match[2]);
    const partialRecovery=side==="BUY"&&purpose==="ENTRY"&&input.type==="MARKET"
      &&input.partialEntryRecoveryPolicy===PARTIAL_ENTRY_RECOVERY_POLICY;
    if (!marketEntry && !partialRecovery && purpose !== (side === "SELL" ? "TP" : input.type === "MARKET" ? "INITIAL" : "ENTRY")
      || input.entryMarketPolicy !== undefined && !marketEntry
      || input.partialEntryRecoveryPolicy!==undefined&&!partialRecovery)
      throw new ExecutorRejection("EXECUTOR_PURPOSE_INVALID", 403);
    const existing = await this.queryOrder(symbol, clientOrderId);
    if (existing) return existing;
    if (!allowCreate) throw new ExecutorRejection("EXECUTOR_SUBMISSION_OUTCOME_UNKNOWN", 503);
    if (!tradingEnabled || killSwitch && side !== "SELL")
      throw new ExecutorRejection("EXECUTOR_TRADING_DISABLED", 403);
    const snapshot = await this.safetySnapshot(symbol);
    const observedOwn = snapshot.openOrders.filter((order) => order.clientOrderId?.startsWith(this.engine ? engineOrderPrefix(this.engine) : `COR1-${match[1]}-`))
      .map((order) => order.clientOrderId).sort();
    const expectedOwn = Array.isArray(input.expectedOwnedOpenIds)
      ? [...input.expectedOwnedOpenIds].sort() : null;
    if (!expectedOwn || new Set(expectedOwn).size !== expectedOwn.length
      || JSON.stringify(observedOwn) !== JSON.stringify(expectedOwn))
      throw new ExecutorPreDispatchRejection("EXECUTOR_UNRECONCILED_OWNED_ORDER", 503);
    const hard = this.engine ? { exposureBrl: this.engine.hard_cap_quote, orderBrl: this.engine.max_order_quote } : EXECUTOR_CAPS[match[1]];
    const maxAsset = Number(input.assetCapBrl), maxGlobal = Number(input.globalCapBrl);
    const beforeAsset = Number(input.assetExposureBeforeBrl), beforeGlobal = Number(input.globalExposureBeforeBrl);
    if (!positive(maxAsset) || maxAsset > hard.exposureBrl || !positive(maxGlobal) || maxGlobal > (this.engine?.account_cap_quote ?? EXECUTOR_CAPS.globalBrl)
      || !Number.isFinite(beforeAsset) || beforeAsset < 0 || !Number.isFinite(beforeGlobal) || beforeGlobal < 0
      || beforeAsset > maxAsset || beforeGlobal > maxGlobal)
      throw new ExecutorRejection("EXECUTOR_HARD_CAP_DENIED", 403);
    let fields, notional;
    if (input.type === "MARKET" && side === "BUY") {
      const quote = String(input.quoteOrderQty ?? "");
      notional = Number(quote);
      if (!DECIMAL.test(quote) || !positive(notional) || !snapshot.account.balances.some((b) => b.asset === (this.engine?.quote_asset ?? "BRL") && b.free + 1e-8 >= notional))
        throw new ExecutorRejection("EXECUTOR_MARKET_BUY_INVALID", 403);
      if (marketEntry && (notional + 1e-8 < snapshot.filters.minNotional
        || snapshot.openOrders.some(order => order.side === "BUY" && order.clientOrderId?.startsWith(
          this.engine ? engineOrderPrefix(this.engine) : `COR1-${match[1]}-`))))
        throw new ExecutorRejection("EXECUTOR_MARKET_ENTRY_UNRECONCILED", 403);
      if(partialRecovery){
        const source=input.partialEntryRecoverySource;
        const own=source&&this.ownership(symbol,source.clientOrderId,"BUY");
        const proof=own&&own[2]===match[2]&&await this.observeOwnedOrder(symbol,source.clientOrderId,source.orderId);
        const parent=proof?.order;
        if(!parent||!["CANCELED","EXPIRED","EXPIRED_IN_MATCH"].includes(parent.status)
          ||parent.side!=="BUY"||parent.executedQuantity!==Number(source.quantity)
          ||parent.cumulativeQuoteQuantity!==Number(source.quote)||parent.executedQuantity<=0
          ||parent.cumulativeQuoteQuantity>=snapshot.filters.minNotional
          ||notional<snapshot.filters.minNotional
          ||notional>snapshot.filters.minNotional+2*snapshot.filters.quantityStep*snapshot.price.price+.01000001
          ||snapshot.openOrders.some(o=>o.clientOrderId&&o.clientOrderId.startsWith(
            this.engine?engineOrderPrefix(this.engine):`COR1-${match[1]}-`)
            &&(o.side==="BUY"||this.ownership(symbol,o.clientOrderId,o.side)[2]===match[2])))
          throw new ExecutorRejection("EXECUTOR_PARTIAL_RECOVERY_UNPROVEN",403);
      }
      fields = { symbol, side, type: "MARKET", quoteOrderQty: quote };
    } else if (input.type === "LIMIT" && (side === "BUY" || side === "SELL")) {
      const quantity = String(input.quantity ?? ""), price = String(input.price ?? "");
      const q = Number(quantity), p = Number(price);
      notional = q * p;
      if (!DECIMAL.test(quantity) || !DECIMAL.test(price) || !positive(q) || !positive(p)
        || q < snapshot.filters.minQuantity || q > snapshot.filters.maxQuantity
        || !exactStep(q, snapshot.filters.quantityStep) || !exactStep(p, snapshot.filters.priceTick)
        || notional + 1e-8 < snapshot.filters.minNotional)
        throw new ExecutorRejection("EXECUTOR_LIMIT_FILTER_INVALID", 403);
      if (side === "BUY" && !snapshot.account.balances.some((b) => b.asset === (this.engine?.quote_asset ?? "BRL") && b.free + 1e-8 >= notional))
        throw new ExecutorPreDispatchRejection("EXECUTOR_QUOTE_BALANCE_INSUFFICIENT", 403);
      if (side === "SELL") {
        const source = this.ownership(symbol, input.sourceBuyClientOrderId, "BUY");
        if (source[2] !== match[2] || !/^\d+$/.test(String(input.sourceBuyOrderId ?? "")))
          throw new ExecutorRejection("EXECUTOR_TP_SOURCE_UNVERIFIED", 403);
        const ownBuy = await this.queryOrder(symbol, input.sourceBuyClientOrderId, input.sourceBuyOrderId);
        let ownedQuantity=ownBuy?.executedQuantity??0;
        if(input.partialEntryRecoverySources!==undefined){
          const pair=input.partialEntryRecoverySources;
          const child=pair&&this.ownership(symbol,pair.recoveryClientOrderId,"BUY");
          const observed=child&&child[2]===match[2]&&pair.recoveryClientOrderId!==input.sourceBuyClientOrderId
            &&await this.observeOwnedOrder(symbol,pair.recoveryClientOrderId,pair.recoveryOrderId);
          const original=ownBuy&&await this.observeOwnedOrder(symbol,input.sourceBuyClientOrderId,input.sourceBuyOrderId);
          if(pair?.policy!==PARTIAL_ENTRY_RECOVERY_POLICY||!original?.order||!observed?.order
            ||!["CANCELED","EXPIRED","EXPIRED_IN_MATCH"].includes(original.order.status)
            ||original.order.executedQuantity<=0||original.order.cumulativeQuoteQuantity>=snapshot.filters.minNotional
            ||!TERMINAL.has(observed.order.status)||observed.order.executedQuantity<=0||observed.order.side!=="BUY"
            ||observed.order.cumulativeQuoteQuantity>snapshot.filters.minNotional+2*snapshot.filters.quantityStep
              *(observed.order.cumulativeQuoteQuantity/observed.order.executedQuantity)+.01000001
            ||snapshot.openOrders.some(o=>o.side==="SELL"&&o.clientOrderId?.startsWith(
              this.engine?engineOrderPrefix(this.engine):`COR1-${match[1]}-`)
              &&this.ownership(symbol,o.clientOrderId,"SELL")[2]===match[2]))
            throw new ExecutorRejection("EXECUTOR_PARTIAL_RECOVERY_TP_UNPROVEN",403);
          const baseFees=[...original.trades,...observed.trades].reduce((sum,t)=>sum+(t.commissionAsset===match[1]?t.commission:0),0);
          ownedQuantity=original.order.executedQuantity+observed.order.executedQuantity-baseFees;
        }
        if (!ownBuy || ownBuy.side !== "BUY" || ownedQuantity + 1e-10 < q)
          throw new ExecutorRejection("EXECUTOR_TP_SOURCE_UNVERIFIED", 403);
        if (!snapshot.account.balances.some((b) => b.asset === match[1] && b.free + 1e-10 >= q))
          throw new ExecutorRejection("EXECUTOR_TP_BASE_BALANCE_INSUFFICIENT", 403);
      }
      fields = { symbol, side, type: "LIMIT", timeInForce: "GTC", quantity, price };
    } else throw new ExecutorRejection("EXECUTOR_ORDER_TYPE_DENIED", 403);
    if (!positive(notional) || side === "BUY" && (notional > hard.orderBrl + 1e-8
      || beforeAsset + notional > maxAsset + 1e-8 || beforeGlobal + notional > maxGlobal + 1e-8))
      throw new ExecutorRejection("EXECUTOR_HARD_CAP_DENIED", 403);
    // TP may be protective while kill switch is ON, never an unowned SELL.
    if (killSwitch && side === "SELL" && !input.sourceBuyClientOrderId)
      throw new ExecutorRejection("EXECUTOR_PROTECTION_UNVERIFIED", 403);
    const stpSupported = snapshot.filters.allowedSelfTradePreventionModes?.includes("EXPIRE_TAKER") === true;
    if (this.requireSelfTradePrevention && !stpSupported)
      throw new ExecutorRejection("EXECUTOR_SELF_TRADE_PREVENTION_UNPROVEN", 503);
    // The incoming order may expire, but an already resident sibling TP/BUY
    // must never be canceled by EXPIRE_MAKER/BOTH. The caller cannot override it.
    const response = await this.signed("POST", "/api/v3/order", { ...fields,
      ...(stpSupported ? { selfTradePreventionMode: "EXPIRE_TAKER" } : {}),
      newClientOrderId: clientOrderId, newOrderRespType: "FULL" });
    if (response.ok) return normalizeOrder(response.body, clientOrderId, this.engine);
    const recovered = await this.queryOrder(symbol, clientOrderId);
    if (recovered) return recovered;
    throw new ExecutorRejection("EXECUTOR_ORDER_POST_UNKNOWN", 503);
  }

  async cancelOwnedBuy({ symbol, clientOrderId, orderId, onlyUnfilled = false }, { tradingEnabled, killSwitch }) {
    this.ownership(symbol, clientOrderId, "BUY");
    if (typeof onlyUnfilled !== "boolean") throw new ExecutorRejection("EXECUTOR_CANCEL_MODE_INVALID", 400);
    if (!tradingEnabled) throw new ExecutorRejection("EXECUTOR_TRADING_DISABLED", 403);
    const current = await this.queryOrder(symbol, clientOrderId, orderId);
    if (!current) throw new ExecutorRejection("EXECUTOR_ORDER_NOT_FOUND", 503);
    if (onlyUnfilled && unfilledCancelResolved(current)) return current;
    if (onlyUnfilled && (current.status !== "NEW" || current.executedQuantity !== 0
      || current.cumulativeQuoteQuantity !== 0))
      throw new ExecutorRejection("EXECUTOR_CANCEL_UNFILLED_UNPROVEN", 503);
    if (!ACTIVE.has(current.status)) throw new ExecutorRejection("EXECUTOR_CANCEL_NOT_ACTIVE", 403);
    await this.safetySnapshot(symbol);
    let response;
    try {
      response = await this.signed("DELETE", "/api/v3/order", {
        symbol, orderId: String(orderId), origClientOrderId: clientOrderId,
        ...(onlyUnfilled || current.status === "NEW" ? { cancelRestrictions: "ONLY_NEW" } : {}) });
    } catch (error) {
      // A typed local gate denied BEFORE the DELETE fetch. Do not relabel it
      // as an ambiguous exchange cancellation or discard its unsent evidence.
      if (error instanceof ExecutorPreDispatchRejection && !this.orderMutationAttempted) throw error;
      if (!onlyUnfilled) throw error;
      // A lost DELETE acknowledgement is observed by exact order identity;
      // no retry DELETE or replacement order is authorized here.
      const recovered = await this.queryOrder(symbol, clientOrderId, orderId);
      if (unfilledCancelResolved(recovered)) return recovered;
      throw new ExecutorRejection("EXECUTOR_CANCEL_OUTCOME_UNKNOWN", 503);
    }
    if (response.ok && response.body.origClientOrderId === clientOrderId
      && String(response.body.orderId) === String(orderId) && response.body.status === "CANCELED")
      return normalizeOrder({ ...response.body, clientOrderId }, clientOrderId, this.engine);
    const recovered = await this.queryOrder(symbol, clientOrderId, orderId);
    if (recovered?.status === "CANCELED" || onlyUnfilled && unfilledCancelResolved(recovered)) return recovered;
    throw new ExecutorRejection("EXECUTOR_CANCEL_OUTCOME_UNKNOWN", 503);
  }
}
