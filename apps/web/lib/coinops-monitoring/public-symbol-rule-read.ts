const BINANCE_PUBLIC_HOSTS = ["https://data-api.binance.vision", "https://api.binance.com"] as const;
export const PUBLIC_SYMBOL_RULE_CACHE_SECONDS = 300;

export function publicSymbolRuleCacheWindow(now: number) {
  return Math.floor(now / (PUBLIC_SYMBOL_RULE_CACHE_SECONDS * 1_000));
}

/** Only successful, exact-symbol responses reach the public display cache. */
export async function fetchPublicSymbolRule(symbol: string, fetcher: typeof fetch = fetch) {
  if (!/^(BTC|SOL)(BRL|USDT|USDC)$/.test(symbol)) throw new Error("COINOPS_DISPLAY_SYMBOL_UNSUPPORTED");
  for (const host of BINANCE_PUBLIC_HOSTS) {
    const response = await fetcher(`${host}/api/v3/exchangeInfo?symbol=${symbol}`, {
      cache: "no-store", signal: AbortSignal.timeout(2_500),
    }).catch(() => null);
    // A limit on public data should end this read without another request.
    if (response?.status === 429 || response?.status === 418) break;
    if (!response?.ok) continue;
    const body = await response.json().catch(() => null) as { symbols?: Array<{
      symbol: string; filters?: Array<{ filterType: string; stepSize?: string }>;
    }> } | null;
    const row = Array.isArray(body?.symbols) && body.symbols.length === 1 ? body.symbols[0] : null;
    const lots = Array.isArray(row?.filters) ? row.filters.filter((item) => item?.filterType === "LOT_SIZE") : [];
    const quantityStep = Number(lots[0]?.stepSize);
    if (row?.symbol === symbol && lots.length === 1 && Number.isFinite(quantityStep) && quantityStep > 0)
      return { symbol, quantityStep, observedAt: new Date().toISOString() };
  }
  throw new Error("COINOPS_DISPLAY_SYMBOL_RULE_UNAVAILABLE");
}
