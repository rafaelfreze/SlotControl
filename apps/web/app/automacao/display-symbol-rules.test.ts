import test from "node:test";
import assert from "node:assert/strict";
import { fetchPublicSymbolRule, publicSymbolRuleCacheWindow } from "../../lib/coinops-monitoring/public-symbol-rule-read.ts";
import { mergeDisplaySymbolRules } from "./display-symbol-rules.ts";

const observedAt = "2026-12-04T02:00:00.000Z";
const btcRule = { symbol: "BTCBRL", quantityStep: .00001, observedAt };
const receivedAt = Date.parse(observedAt) - 30_000; // Independent phone clock.

test("the current collection window cannot reuse an expired provider cache key", () => {
  const at = Date.parse(observedAt);
  assert.equal(publicSymbolRuleCacheWindow(at), publicSymbolRuleCacheWindow(at + 299_999));
  assert.notEqual(publicSymbolRuleCacheWindow(at), publicSymbolRuleCacheWindow(at + 300_000));
  const serverTime = new Date(at + 20 * 60_000).toISOString();
  assert.notEqual(publicSymbolRuleCacheWindow(at), publicSymbolRuleCacheWindow(Date.parse(serverTime)));
  assert.deepEqual(mergeDisplaySymbolRules([], [btcRule], serverTime, receivedAt), []);
  const refreshed = { ...btcRule, observedAt: serverTime };
  assert.deepEqual(mergeDisplaySymbolRules([], [refreshed], serverTime, receivedAt),
    [{ ...refreshed, expiresAt: receivedAt + 600_000 }]);
});

test("display evidence survives an incomplete response and expires on its original schedule", () => {
  const collected = mergeDisplaySymbolRules([], [btcRule], "2026-12-04T02:01:00.000Z", receivedAt);
  assert.deepEqual(collected, [{ ...btcRule, expiresAt: receivedAt + 540_000 }]);
  assert.deepEqual(mergeDisplaySymbolRules(collected, [], undefined, receivedAt + 45_000), collected);
  assert.deepEqual(mergeDisplaySymbolRules(collected, [btcRule], "2026-12-04T02:02:00.000Z", receivedAt + 60_000), collected);
  assert.deepEqual(mergeDisplaySymbolRules(collected, [], undefined, receivedAt + 540_000), []);
  assert.deepEqual(mergeDisplaySymbolRules([], [btcRule], "2026-12-04T02:10:00.000Z", receivedAt), []);
  assert.deepEqual(mergeDisplaySymbolRules([], [{ ...btcRule, quantityStep: 0 }], observedAt, receivedAt), []);
});

test("public rule fallback accepts only the exact Binance symbol and valid LOT_SIZE", async () => {
  const hosts: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    const target = new URL(String(url));
    hosts.push(target.hostname);
    assert.equal(target.searchParams.get("symbol"), btcRule.symbol);
    return target.hostname === "data-api.binance.vision" ? new Response(null, { status: 503 })
      : Response.json({ symbols: [{ symbol: btcRule.symbol, filters: [{ filterType: "LOT_SIZE", stepSize: "0.00001" }] }] });
  };
  const proof = await fetchPublicSymbolRule(btcRule.symbol, fetcher);
  assert.equal(proof.quantityStep, btcRule.quantityStep);
  assert.equal(proof.symbol, btcRule.symbol);
  assert.deepEqual(hosts, ["data-api.binance.vision", "api.binance.com"]);
  await assert.rejects(fetchPublicSymbolRule(btcRule.symbol, async () => Response.json({
    symbols: [{ symbol: "BTCUSDT", filters: [{ filterType: "LOT_SIZE", stepSize: "0.00001" }] }],
  })), /COINOPS_DISPLAY_SYMBOL_RULE_UNAVAILABLE/);
});

test("a public Binance throttle does not trigger another request", async () => {
  let calls = 0;
  await assert.rejects(fetchPublicSymbolRule(btcRule.symbol, async () => {
    calls++;
    return new Response(null, { status: 429 });
  }), /COINOPS_DISPLAY_SYMBOL_RULE_UNAVAILABLE/);
  assert.equal(calls, 1);
});
