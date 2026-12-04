import "server-only";
import { unstable_cache } from "next/cache";
import { fetchPublicSymbolRule, publicSymbolRuleCacheWindow, PUBLIC_SYMBOL_RULE_CACHE_SECONDS } from "./public-symbol-rule-read";

export async function readPublicSymbolRule(symbol: string) {
  if (!/^(BTC|SOL)(BRL|USDT|USDC)$/.test(symbol)) return null;
  try {
    // The display needs the original, fresh observation. A failed background
    // revalidation can otherwise keep serving an expired entry indefinitely.
    const window = publicSymbolRuleCacheWindow(Date.now());
    const cached = unstable_cache(fetchPublicSymbolRule, ["coinops-public-display-symbol-rule-v3", String(window)],
      { revalidate: PUBLIC_SYMBOL_RULE_CACHE_SECONDS });
    return await cached(symbol);
  } catch { return null; }
}
