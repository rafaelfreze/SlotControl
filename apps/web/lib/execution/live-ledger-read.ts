import { LiveLedgerReadFailed, LiveReadUnavailable } from "./live-read-error.ts";
import { DEFAULT_ENGINE_SLOT_COUNT, hasCompletePhysicalSlotSet } from "./engine-slot-topology.ts";

type Resource = "slots" | "orders" | "slot_accounts" | "run_snapshot" | "monthly_target" | "monthly_gains"
  | "bulk_checkpoint" | "config_gate" | "quote_cap" | "preparation" | "operator" | "ath_profile"
  | "exposure_runs" | "exposure_engines" | "exposure_slots" | "exposure_orders"
  | "capital_refresh_events" | "entry_priority_watchdog_alert"
  | "reset_recovery_milestone" | "reset_recovery_lineage"
  | "account_budget_alert" | "account_budget_decision" | "account_budget_reservation";
type Response<T> = { data: T[] | null; error: unknown; status?: number; success?: boolean;
  count?: number | null; statusText?: string };
const CONNECTION_CODES = new Set(["PGRST000", "PGRST001", "PGRST002", "PGRST003",
  "08000", "08003", "08006", "53300", "57014"]);

/** Only GET builders belong here. No mutation, dispatch or whole trading step
 * may inherit this retry. Error messages/details never leave this boundary. */
export async function observeLedgerRows<T>(resource: Resource, query: PromiseLike<Response<T>>,
  deadline: AbortSignal, attempt: number): Promise<T[]> {
  const path = `ledger/${resource}`;
  let result: Response<T>;
  try { result = await query; }
  catch (error) {
    if (error instanceof TypeError || error instanceof DOMException
      && ["AbortError", "TimeoutError"].includes(error.name))
      throw new LiveReadUnavailable("COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", path, attempt);
    throw new LiveLedgerReadFailed(path, attempt, null, null);
  }
  if (result.error) {
    const provider = result.error as { code?: unknown; message?: unknown };
    const code = typeof provider.code === "string" ? provider.code.trim() : "";
    const status = Number.isInteger(result.status) && result.status! >= 0 && result.status! <= 599
      ? result.status! : null;
    // The SDK catch returns status 0 with no upstream code when fetch or
    // response consumption rejects. Its message depends on the transport.
    const sdkReadRejected = status === 0 && provider.code === "" && result.success === false
      && result.data === null && result.count === null && result.statusText === "";
    const network = status === 0 && (sdkReadRejected || typeof provider.message === "string"
      && /^TypeError:\s*fetch failed(?:\s|$)/.test(provider.message));
    // PostgREST JS returns this envelope when JSON.parse fails on a successful
    // response. A malformed order page must be discarded and read again.
    const invalidOrderJson = (resource === "orders" || resource === "run_snapshot") && status === 200
      && result.success === false && result.data === null && result.count === null
      && Object.keys(provider).length === 1 && Object.hasOwn(provider, "message")
      && typeof provider.message === "string" && provider.message.length > 0;
    // A deadline never overrides a real permission/schema/identity error.
    const connection = CONNECTION_CODES.has(code) && ([503, 504].includes(status ?? -1)
      || code === "57014" && status === 500);
    if (connection || !code
      // Cloudflare521/525 report origin connectivity/TLS failure, not a DB/schema
      // verdict. This GET-only boundary still enforces the same two attempts
      // and persistent-outage checkpoint. Never ignore a provider error code.
      && (deadline.aborted || network || invalidOrderJson || [502, 503, 504, 521, 525].includes(status ?? -1)))
      throw new LiveReadUnavailable("COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", path, attempt, status, code);
    throw new LiveLedgerReadFailed(path, attempt, status, code);
  }
  if (!Array.isArray(result.data)) throw new Error("COINOPS_LIVE_LEDGER_INCOMPLETE");
  return result.data;
}

/** Discard the entire partial read and retry once under a fresh 5s deadline.
 * Exhaustion is checkpointed by the normal reconciler, not by a second trader. */
export async function boundedLedgerRead<T>(read: (deadline: AbortSignal, attempt: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await read(AbortSignal.timeout(5_000), attempt); }
    catch (error) {
      if (!(error instanceof LiveReadUnavailable)
        || error.code !== "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE" || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

/** Required singleton GET: keep the provider evidence, but never turn a
 * successful missing/malformed configuration into an observation retry. */
export async function observeLedgerRecord<T extends object>(resource: Resource,
  query: PromiseLike<Omit<Response<T>, "data"> & { data: T | null }>,
  deadline: AbortSignal, attempt: number, missingCode: string): Promise<T> {
  const rows = await observeLedgerRows<T>(resource, Promise.resolve(query).then(result => ({
    ...result, data: result.data === null ? (result.error ? null : []) : [result.data],
  })), deadline, attempt);
  if (rows.length !== 1 || !rows[0] || typeof rows[0] !== "object" || Array.isArray(rows[0]))
    throw new Error(missingCode);
  return rows[0];
}

export function assertPhysicalLedger(rows: { slot_number: number }[], slotCount = DEFAULT_ENGINE_SLOT_COUNT) {
  if (!hasCompletePhysicalSlotSet(rows.map(row => row.slot_number), slotCount))
    throw new Error("COINOPS_LIVE_LEDGER_INCOMPLETE");
}
