import "server-only";
import { unstable_cache } from "next/cache";
import { fetchPublicSymbolRule } from "./public-symbol-rule-read";

/** Public display-only LOT_SIZE evidence; never used to authorize trading.
 * Cache key contains the symbol and stores the real collection time. */
const cachedPublicSymbolRule = unstable_cache(fetchPublicSymbolRule, ["coinops-public-display-symbol-rule-v2"], { revalidate: 300 });

export async function readPublicSymbolRule(symbol: string) {
  if (!/^(BTC|SOL)(BRL|USDT|USDC)$/.test(symbol)) return null;
  try {
    return await cachedPublicSymbolRule(symbol);
  } catch { return null; }
}
