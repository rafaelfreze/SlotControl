import { AsyncLocalStorage } from "node:async_hooks";

const REF_HOST = "otdfpmsegjxpqrzisfmi.supabase.co";
const MAX_COUNTER = 1_000_000_000;
const MAX_BYTES = Number.MAX_SAFE_INTEGER;
export const DATA_IO_CATEGORIES = ["LEDGER", "ROUTING", "CAPITAL", "STRATEGY", "WATCHDOG", "CAPACITY", "OBSERVABILITY", "OTHER_COINOPS"] as const;
export type DataIoCategory = typeof DATA_IO_CATEGORIES[number];
export type DataIoCounters = { requests: number; responses: number; request_errors: number;
  decoded_payload_bytes: number; completed: number; cancelled: number; body_errors: number; unmeasured: number; open_responses: number };
export type DataIoSummary = { version: 1; metric: "decoded_payload_bytes"; saturated: boolean;
  categories: Partial<Record<DataIoCategory, DataIoCounters>> };
type Bucket = Omit<DataIoCounters, "open_responses">;
export type DataIoScope = { closed: boolean; saturated: boolean; categories: Partial<Record<DataIoCategory, Bucket>> };
type RequestObservation = { scope: DataIoScope; bucket: Bucket; settled: boolean; terminal: boolean };
const context = new AsyncLocalStorage<DataIoScope>();

export function createDataIoScope(): DataIoScope { return { closed: false, saturated: false, categories: {} }; }
export function runWithDataIoScope<T>(scope: DataIoScope, work: () => T): T { return context.run(scope, work); }

function add(observation: RequestObservation, field: keyof Bucket, value = 1) {
  try {
    if (observation.scope.closed || !Number.isFinite(value) || value < 0) return;
    const maximum = field === "decoded_payload_bytes" ? MAX_BYTES : MAX_COUNTER;
    const next = observation.bucket[field] + value;
    if (next > maximum) observation.scope.saturated = true;
    observation.bucket[field] = Math.min(maximum, next);
  } catch { /* Counters never alter the fetch or its body. */ }
}

/** Classification never stores a URL, querystring, request headers, IDs or body.
 * Schema+official host are required; other products are not measured. */
export function dataIoCategory(input: RequestInfo | URL, init?: RequestInit): DataIoCategory | null {
  try {
    const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    if (url.hostname !== REF_HOST || !url.pathname.startsWith("/rest/v1/")) return null;
    const headers = new Headers(init?.headers ?? request?.headers);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (headers.get(method === "GET" || method === "HEAD" ? "accept-profile" : "content-profile") !== "coinops") return null;
    let name = url.pathname.slice("/rest/v1/".length);
    if (!/^(?:rpc\/)?[a-z0-9_]+$/.test(name)) return null;
    // Restricted wrappers change authorization, not the measured work. Keep
    // the same fixed categories without recording RPC arguments or identities.
    if (/^rpc\/coordinator_(?:read_live_ledger_snapshot_compact_v4|read_executor_engine_binding)$/.test(name))
      name = name.replace("rpc/coordinator_", "rpc/");
    else if (name === "coordinator_slot_gain_totals") name = "robot_v1_slot_gain_totals";
    else if (["coordinator_account_executor_connections", "coordinator_executor_shards"].includes(name)) name = "executor_shards";
    if (/^(?:rpc\/)?(?:read_live_ledger_snapshot(?:_compact(?:_v[0-9]+)?)?|robot_v1_(?:live_(?:runs|slots|orders|events|preparations)|slot_gain_totals))$/.test(name)) return "LEDGER";
    if (/^(?:rpc\/read_executor_engine_binding|operators|exchange_accounts|trading_engines|executor_shards)$/.test(name)) return "ROUTING";
    if (/^(?:account_quote_caps|robot_v1_.*(?:capital|contribution).*)$/.test(name)) return "CAPITAL";
    if (/^(?:robot_v1_ath_profiles|strategy_bulk_.*|rpc\/.*(?:monthly|cumulative|entry_level).*)$/.test(name)) return "STRATEGY";
    if (/^watchdog_/.test(name)) return "WATCHDOG";
    if (/^executor_capacity_/.test(name)) return "CAPACITY";
    if (/^(?:operational_job_|rpc\/(?:record_operational_job_audit|observe_operational_job_liveness|read_operational_job_health|claim_operational_job_delivery|finish_operational_job_delivery))/.test(name)) return "OBSERVABILITY";
    return "OTHER_COINOPS";
  } catch { return null; }
}

export function startDataIoRequest(input: RequestInfo | URL, init?: RequestInit): RequestObservation | null {
  try {
    const scope = context.getStore();
    if (!scope || scope.closed) return null;
    const category = dataIoCategory(input, init);
    if (!category) return null;
    const bucket = scope.categories[category] ??= { requests: 0, responses: 0, request_errors: 0,
      decoded_payload_bytes: 0, completed: 0, cancelled: 0, body_errors: 0, unmeasured: 0 };
    const observation = { scope, bucket, settled: false, terminal: false };
    add(observation, "requests");
    return observation;
  } catch { return null; }
}

export function failedDataIoRequest(observation: RequestObservation | null) {
  try {
    if (!observation || observation.settled) return;
    observation.settled = true; add(observation, "request_errors");
  } catch { /* Diagnostic errors never change fetch failures. */ }
}

function finish(observation: RequestObservation, kind: "completed" | "cancelled" | "body_errors" | "unmeasured") {
  try {
    if (observation.terminal) return;
    observation.terminal = true; add(observation, kind);
  } catch { /* Diagnostic-only. */ }
}

/** Response metadata/headers retain their original values and guard semantics.
 * A consumer clone tees the already-counted source; it does not create another
 * observation or count the same downloaded payload twice. */
function preserveMetadata(result: Response, source: Response): Response {
  Object.defineProperties(result, { url: { get: () => source.url }, redirected: { get: () => source.redirected },
    type: { get: () => source.type }, headers: { get: () => source.headers },
    clone: { value: function (this: Response) {
      const cloned = Response.prototype.clone.call(this);
      return this === result ? preserveMetadata(cloned, source) : cloned;
    } } });
  return result;
}

/** Lazy zero-prefetch pass-through. Chunks are forwarded by reference, not
 * cloned, buffered or decoded again. Count bytes consumed from fetch's decoded
 * body, never Content-Length or billable/compressed network egress. */
export function observeDataIoResponse(response: Response, observation: RequestObservation | null): Response {
  if (!observation) return response;
  try {
    observation.settled = true; add(observation, "responses");
    if (!response.body) { finish(observation, "completed"); return response; }
    if (response.bodyUsed || response.body.locked || response.status < 200 || response.status > 599) {
      finish(observation, "unmeasured"); return response;
    }
    const original = response.body;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          reader ??= original.getReader();
          const value = await reader.read();
          if (cancelled) return;
          if (value.done) {
            finish(observation, "completed");
            try { reader.releaseLock(); } catch { /* Body completion is authoritative. */ }
            controller.close();
          } else {
            try { add(observation, "decoded_payload_bytes", value.value.byteLength); } catch { /* Best effort. */ }
            controller.enqueue(value.value);
          }
        } catch (error) {
          try { finish(observation, "body_errors"); } catch { /* Best effort. */ }
          try { reader?.releaseLock(); } catch { /* Preserve the original error. */ }
          controller.error(error);
        }
      },
      async cancel(reason) {
        cancelled = true;
        try { finish(observation, "cancelled"); } catch { /* Best effort. */ }
        try { if (reader) await reader.cancel(reason); else await original.cancel(reason); }
        finally { try { reader?.releaseLock(); } catch { /* Native cancellation result wins. */ } }
      },
    }, { highWaterMark: 0 });
    // Reader acquisition is lazy. If construction fails, the original body was
    // never locked, read or canceled and remains usable by the business parser.
    return preserveMetadata(new Response(body, { status: response.status, statusText: response.statusText,
      headers: response.headers }), response);
  } catch {
    try { finish(observation, "unmeasured"); } catch { /* Best effort. */ }
    return response;
  }
}

export function closeDataIoScope(scope: DataIoScope): DataIoSummary | null {
  scope.closed = true;
  const categories: DataIoSummary["categories"] = {};
  for (const category of DATA_IO_CATEGORIES) {
    const bucket = scope.categories[category];
    if (bucket) categories[category] = { ...bucket,
      open_responses: Math.max(0, bucket.responses - bucket.completed - bucket.cancelled - bucket.body_errors - bucket.unmeasured) };
  }
  return Object.keys(categories).length ? { version: 1, metric: "decoded_payload_bytes", saturated: scope.saturated, categories } : null;
}
