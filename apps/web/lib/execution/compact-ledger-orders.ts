/** Lossless, invocation-local transport only. Never a financial cache. */
export function decodeCompactLedgerOrders<T>(snapshot: {
  transport_version?: unknown; orders?: unknown; order_configs?: unknown;
}): T[] {
  const fail = (): never => { throw new Error("COINOPS_LIVE_LEDGER_INCOMPLETE"); };
  if (snapshot.transport_version !== 2 || !Array.isArray(snapshot.orders)
    || !Array.isArray(snapshot.order_configs) || snapshot.orders.length > 500
    || snapshot.order_configs.length > 500) return fail();
  const configs = snapshot.order_configs;
  return snapshot.orders.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
    const row = value as Record<string, unknown>, ref = row.config_snapshot_ref;
    if (Object.hasOwn(row, "config_snapshot") || !Object.hasOwn(row, "config_snapshot_ref")
      || typeof ref !== "number" || !Number.isInteger(ref) || ref < 0 || ref >= configs.length)
      return fail();
    const { config_snapshot_ref: _ref, ...order } = row;
    // Preserve independent object identity, just like a normal JSON response.
    return { ...order, config_snapshot: structuredClone(configs[ref]) } as T;
  });
}
