import { LiveReadUnavailable } from "./live-read-error.ts";

type FeePrice = { symbol: string; price: number; observedAt: string };
type FeeSnapshot = { observed_at: string; balances: Array<{ asset: string; free: number }>;
  bnb_quote_price?: FeePrice | null; bnb_brl_price?: FeePrice | null };

/** The advisory threshold is independent of order funding and fee valuation. */
export const LIVE_BNB_FEE_MINIMUM_EXCLUSIVE = 0.00001;
const fresh = (timestamp: string, now: number) => {
  const observed = Date.parse(timestamp);
  return Number.isFinite(now) && Number.isFinite(observed) && now - observed <= 30_000 && observed - now <= 2_000;
};

export function liveBnbFeeReserveObservation(state: FeeSnapshot, quoteAsset: string, now = Date.now()) {
  const rows = state.balances.filter((row) => row.asset === "BNB");
  const free = rows[0]?.free;
  if (!/^(BRL|USDT)$/.test(quoteAsset) || !fresh(state.observed_at, now)
    || rows.length !== 1 || !Number.isFinite(free) || free < 0) return null;
  return { sufficient: free > LIVE_BNB_FEE_MINIMUM_EXCLUSIVE, free_bnb: free,
    minimum_bnb_exclusive: LIVE_BNB_FEE_MINIMUM_EXCLUSIVE, quote_asset: quoteAsset,
    balance_observed_at: state.observed_at };
}

/** Compatibility proof for recovery of a historical BNB-read incident. */
export function liveBnbFeeBalanceCheck(state: FeeSnapshot, quoteAsset: string, now = Date.now()) {
  const balance = liveBnbFeeReserveObservation(state, quoteAsset, now);
  // The old name is compatibility only: its symbol must still be the exact quote.
  const price = state.bnb_quote_price ?? state.bnb_brl_price;
  if (!balance || !price || price.symbol !== `BNB${quoteAsset}` || !Number.isFinite(price.price)
    || price.price <= 0 || !fresh(price.observedAt, now))
    throw new LiveReadUnavailable("COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE", "snapshot/bnb_fee", 1);
  return { ...balance, bnb_price: price.price,
    bnb_price_symbol: price.symbol, bnb_price_observed_at: price.observedAt };
}
