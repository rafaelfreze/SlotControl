const PAGE_SIZE = 500;
const MAX_ITEMS_PER_CONFIG = 100;
const MAX_ITEMS = PAGE_SIZE * MAX_ITEMS_PER_CONFIG;

const incomplete = (): never => { throw new Error("COINOPS_LIVE_LEDGER_INCOMPLETE"); };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) return incomplete();
  for (const item of value) if (item === undefined) return incomplete();
  return value;
}

function dereference<T>(value: unknown, dictionary: readonly T[]): T {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= dictionary.length)
    return incomplete();
  return dictionary[value]!;
}

/** Unpacks only the transport. Ownership and financial validation still follow
 * on the canonical rows with all original config fields present. */
export function decodeCompactLedgerOrdersV3<T>(snapshot: {
  transport_version?: unknown; orders?: unknown; order_configs?: unknown;
  price_sources?: unknown; priority_assignments?: unknown;
}): T[] {
  if (snapshot.transport_version !== 3) return incomplete();
  const orders = list(snapshot.orders, PAGE_SIZE);
  const priceSources = list(snapshot.price_sources, MAX_ITEMS).map((value): [string, unknown] => {
    const entry = list(value, 2);
    if (entry.length !== 2 || typeof entry[0] !== "string") return incomplete();
    return [entry[0], entry[1]];
  });
  const assignments = list(snapshot.priority_assignments, MAX_ITEMS);
  const configs = list(snapshot.order_configs, PAGE_SIZE).map((value) => {
    const parts = list(value, 3);
    if (parts.length !== 3) return incomplete();
    const [base, sourceRefs, assignmentRefs] = parts;
    if (sourceRefs === null && assignmentRefs === null) return base;
    if (!record(base)) return incomplete();
    const config = { ...base };
    if (sourceRefs !== null) {
      if (Object.hasOwn(config, "entry_price_sources")) return incomplete();
      const entries = list(sourceRefs, MAX_ITEMS_PER_CONFIG).map((ref) => dereference(ref, priceSources));
      if (new Set(entries.map(([key]) => key)).size !== entries.length) return incomplete();
      config.entry_price_sources = Object.fromEntries(entries);
    }
    if (assignmentRefs !== null) {
      const checkpoint = config.entry_priority_checkpoint;
      if (!Object.hasOwn(config, "entry_priority_checkpoint") || !record(checkpoint)
        || Object.hasOwn(checkpoint, "assignments")) return incomplete();
      config.entry_priority_checkpoint = {
        ...checkpoint,
        // The original JSON array contained separate copies, even when values matched.
        assignments: list(assignmentRefs, MAX_ITEMS_PER_CONFIG).map((ref) => structuredClone(dereference(ref, assignments))),
      };
    }
    return config;
  });

  return orders.map((value) => {
    if (!record(value) || Object.hasOwn(value, "config_snapshot") || !Object.hasOwn(value, "config_snapshot_ref"))
      return incomplete();
    const { config_snapshot_ref, ...order } = value;
    // A page-local template must never alias another decoded order.
    return structuredClone({ ...order, config_snapshot: dereference(config_snapshot_ref, configs) }) as T;
  });
}
