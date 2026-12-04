const RULE_MAX_AGE_MS = 10 * 60_000;
type SymbolRule = { symbol: string; quantityStep: number; observedAt: string };
export type DisplaySymbolRule = SymbolRule & { expiresAt: number };

/** A temporary incomplete response must not erase an observation while its
 * original lifetime is still valid. Calculate provider age on the server clock. */
export function mergeDisplaySymbolRules(previous: readonly DisplaySymbolRule[], incoming: readonly SymbolRule[],
  serverObservedAt: string | undefined, receivedAt: number): DisplaySymbolRule[] {
  const rules = new Map(previous.filter((rule) => rule.expiresAt > receivedAt).map((rule) => [rule.symbol, rule]));
  const serverTime = Date.parse(serverObservedAt ?? "");
  for (const rule of incoming) {
    if (!rule || !/^(BTC|SOL)(BRL|USDT|USDC)$/.test(rule.symbol)
      || !Number.isFinite(rule.quantityStep) || rule.quantityStep <= 0) continue;
    const observed = Date.parse(rule.observedAt), age = serverTime - observed;
    if (!Number.isFinite(age) || age < 0 || age >= RULE_MAX_AGE_MS
      || observed <= Date.parse(rules.get(rule.symbol)?.observedAt ?? "")) continue;
    rules.set(rule.symbol, { ...rule, expiresAt: receivedAt + RULE_MAX_AGE_MS - age });
  }
  return [...rules.values()];
}
