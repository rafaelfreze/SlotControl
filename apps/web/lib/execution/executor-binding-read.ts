import { boundedLedgerRead, observeLedgerRecord } from "./live-ledger-read.ts";
import { LiveLedgerReadFailed, LiveReadUnavailable } from "./live-read-error.ts";

/** Exact server-side routing GET only. A returned provider outage is not proof
 * of a foreign/missing engine; a real missing row still fails the binding guard.
 * Reuse the canonical read classifier, never a write or whole trading retry. */
export async function observeExecutorBindingRecord<T extends object>(
  query: PromiseLike<{ data: T | null; error: unknown; status?: number }>,
  deadline: AbortSignal, attempt: number): Promise<T> {
  const path = "executor_binding/snapshot";
  try {
    return await observeLedgerRecord("operator", query, deadline, attempt, "EXECUTOR_ENGINE_SHARD_DENIED");
  } catch (error) {
    if (error instanceof LiveReadUnavailable)
      // Keep the canonical code until the entire bounded observation completes.
      throw new LiveReadUnavailable(error.code, path, attempt, error.httpStatus, error.providerCode);
    if (error instanceof LiveLedgerReadFailed) {
      const failure = new LiveLedgerReadFailed(path, attempt, error.httpStatus, error.providerCode);
      failure.message = "COINOPS_EXECUTOR_BINDING_READ_FAILED";
      throw failure;
    }
    throw error;
  }
}
/** Two complete GET attempts, each with one fresh 5s deadline and 250ms delay.
 * Failed/partial observations cannot become cached routing or authorize a POST. */
export async function boundedExecutorBindingRead<T>(read: (deadline: AbortSignal, attempt: number) => Promise<T>): Promise<T> {
  try { return await boundedLedgerRead(read); }
  catch (error) {
    if (error instanceof LiveReadUnavailable && error.code === "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE")
      throw new LiveReadUnavailable("COINOPS_EXECUTOR_BINDING_READ_UNAVAILABLE", error.path,
        error.attempts, error.httpStatus, error.providerCode);
    throw error;
  }
}
