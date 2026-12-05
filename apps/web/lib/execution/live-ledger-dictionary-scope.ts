import { AsyncLocalStorage } from "node:async_hooks";
import { decodeCompactLedgerOrdersV3 } from "./compact-ledger-v3.ts";

export type LiveLedgerDictionaryScope = { run_id: string; tenant_id: string; trading_engine_id: string };
type Dictionary = { order_configs: unknown[]; price_sources: unknown[]; priority_assignments: unknown[] };
type Store = { scope: Readonly<LiveLedgerDictionaryScope>; closed: boolean;
  dictionary: { sha256: string; data: Readonly<Dictionary> } | null };
const storage = new AsyncLocalStorage<Store>();
const KEYS = ["order_configs", "price_sources", "priority_assignments"] as const;
const SCOPE_KEYS = ["run_id", "tenant_id", "trading_engine_id"] as const;
const SHA256 = /^[a-f0-9]{64}$/;
const incomplete = (): never => { throw new Error("COINOPS_LIVE_LEDGER_INCOMPLETE"); };
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function scopeValue(value: unknown): Readonly<LiveLedgerDictionaryScope> {
  if (!object(value) || Object.keys(value).length !== SCOPE_KEYS.length
    || SCOPE_KEYS.some(key => !Object.hasOwn(value, key) || typeof value[key] !== "string" || !value[key].length)) return incomplete();
  return Object.freeze({ run_id: value.run_id as string, tenant_id: value.tenant_id as string,
    trading_engine_id: value.trading_engine_id as string });
}
function sameScope(left: Readonly<LiveLedgerDictionaryScope>, right: Readonly<LiveLedgerDictionaryScope>) {
  return SCOPE_KEYS.every(key => left[key] === right[key]);
}
function close(store: Store) { store.closed = true; store.dictionary = null; }

/** Owns at most one first-page configuration dictionary for this claimed run.
 * It is not a lease, authorization or a cache of financial rows. Closed async
 * descendants retain no usable dictionary, even if their context survives. */
export function withLiveLedgerDictionaryScope<T>(scope: LiveLedgerDictionaryScope, work: () => Promise<T>): Promise<T>;
export function withLiveLedgerDictionaryScope<T>(scope: LiveLedgerDictionaryScope, work: () => T): T;
export function withLiveLedgerDictionaryScope<T>(scope: LiveLedgerDictionaryScope, work: () => T): T {
  const identity = scopeValue(scope), current = storage.getStore();
  if (current && !current.closed) {
    if (!sameScope(current.scope, identity)) return incomplete();
    return work();
  }
  const store: Store = { scope: identity, closed: false, dictionary: null };
  try {
    const result = storage.run(store, work);
    if (result !== null && (typeof result === "object" || typeof result === "function")
      && typeof (result as { then?: unknown }).then === "function")
      return Promise.resolve(result).finally(() => close(store)) as T;
    close(store);return result;
  } catch (error) { close(store);throw error; }
}

/** Null outside a live invocation. A different run/tenant/engine never borrows
 * the current dictionary, even if its configs happen to have the same values. */
export function knownLiveLedgerDictionarySha256(scope: LiveLedgerDictionaryScope): string | null {
  const current = storage.getStore();
  if (!current || current.closed) return null;
  if (!sameScope(current.scope, scopeValue(scope))) return incomplete();
  return current.dictionary?.sha256 ?? null;
}

/** JSON validation is limited to configuration templates, never financial rows.
 * Repeated values are allowed; cyclic/non-JSON objects cannot come from JSONB. */
function assertJson(value: unknown) {
  const ancestors = new WeakSet<object>();
  const pending: Array<{ value: unknown; leaving?: boolean }> = [{ value }];
  while (pending.length) {
    const item = pending.pop()!, current = item.value;
    if (current === null || typeof current === "string" || typeof current === "boolean") continue;
    if (typeof current === "number") { if (!Number.isFinite(current)) return incomplete();continue; }
    if (typeof current !== "object") return incomplete();
    if (item.leaving) { ancestors.delete(current);continue; }
    if (ancestors.has(current)) return incomplete();
    const prototype = Object.getPrototypeOf(current);
    if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null) return incomplete();
    ancestors.add(current);pending.push({ value: current, leaving: true });
    if (Array.isArray(current)) {
      if (Reflect.ownKeys(current).length !== current.length + 1) return incomplete();
      for (let index = 0; index < current.length; index++) {
        if (!Object.hasOwn(current, index)) return incomplete();
        const descriptor = Object.getOwnPropertyDescriptor(current, index);
        if (!descriptor || !Object.hasOwn(descriptor, "value")) return incomplete();
        pending.push({ value: descriptor.value });
      }
    } else {
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== "string") return incomplete();
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return incomplete();
        pending.push({ value: descriptor.value });
      }
    }
  }
}

function privateDictionary(value: Dictionary): Readonly<Dictionary> {
  const cloned = structuredClone(value), pending: object[] = [cloned], seen = new WeakSet<object>();
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const item of Object.values(current)) if (item !== null && typeof item === "object") pending.push(item);
    Object.freeze(current);
  }
  return cloned;
}

/** The SHA is computed by the current authenticated MVCC SQL read and includes
 * version + run/tenant/engine + the full canonical dictionary. JSONB's numeric
 * and key serialization is not re-hashed differently in JavaScript.
 * Only the three configuration arrays can be restored, and only when that
 * fresh server proof exactly equals BOTH the sent SHA and private cached SHA.
 * All orders/slots/accounts always belong to the new response. */
export function decodeCompactLedgerOrdersV4<T>(snapshot: unknown, scope: LiveLedgerDictionaryScope,
  sentKnownSha256: string | null = null): T[] {
  try {
    const expected = scopeValue(scope), current = storage.getStore();
    if (current && !current.closed && !sameScope(current.scope, expected)) return incomplete();
    if (!object(snapshot) || snapshot.transport_version !== 4
      || typeof snapshot.dictionary_sha256 !== "string" || !SHA256.test(snapshot.dictionary_sha256)
      || typeof snapshot.dictionary_unchanged !== "boolean"
      || !sameScope(scopeValue(snapshot.dictionary_scope), expected)
      || sentKnownSha256 !== null && (typeof sentKnownSha256 !== "string" || !SHA256.test(sentKnownSha256))
      || !Array.isArray(snapshot.slots) || snapshot.slots.length > 100 || snapshot.slots.some(row => !object(row))
      || !Array.isArray(snapshot.accounts) || snapshot.accounts.length > 100 || snapshot.accounts.some(row => !object(row))) return incomplete();
    let dictionary: Readonly<Dictionary>;
    if (snapshot.dictionary_unchanged) {
      if (KEYS.some(key => Object.hasOwn(snapshot, key)) || !current || current.closed || !current.dictionary
        || sentKnownSha256 === null || snapshot.dictionary_sha256 !== sentKnownSha256
        || current.dictionary.sha256 !== sentKnownSha256) return incomplete();
      dictionary = current.dictionary.data;
    } else {
      if (KEYS.some(key => !Object.hasOwn(snapshot, key) || !Array.isArray(snapshot[key]))
        || (snapshot.order_configs as unknown[]).length > 500
        || (snapshot.price_sources as unknown[]).length > 50_000
        || (snapshot.priority_assignments as unknown[]).length > 50_000) return incomplete();
      dictionary = { order_configs: snapshot.order_configs as unknown[], price_sources: snapshot.price_sources as unknown[],
        priority_assignments: snapshot.priority_assignments as unknown[] };
      assertJson(dictionary);
    }
    const orders = decodeCompactLedgerOrdersV3<T>({ transport_version: 3, orders: snapshot.orders,
      order_configs: dictionary.order_configs, price_sources: dictionary.price_sources, priority_assignments: dictionary.priority_assignments });
    if (!snapshot.dictionary_unchanged) {
      // Validate before installing. A malformed new response never falls back
      // to a previous template and cannot poison it for the next fresh GET.
      if (current && !current.closed)
        current.dictionary = { sha256: snapshot.dictionary_sha256, data: privateDictionary(dictionary as Dictionary) };
    }
    return orders;
  } catch { return incomplete(); }
}
