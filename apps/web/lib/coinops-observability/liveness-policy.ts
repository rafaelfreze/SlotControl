export type LivenessObserver = "coinops-push" | "coinops-capacity";
type ObserverDependencies = {
  authorized: (request: Request) => boolean;
  before: () => Promise<void>;
  after: () => Promise<void>;
  failure: () => void;
  now?: () => number;
};

/** Detect before evaluating business imports. Delivery is after the normal
 * critical path, only with >15s of the existing 60s route budget remaining.
 * Neither observation nor notifications can retry/alter a financial handler. */
export async function observeCronContinuity(request: Request, execute: () => Promise<Response>, dependencies: ObserverDependencies) {
  if (!dependencies.authorized(request)) return execute();
  const now = dependencies.now ?? Date.now;
  const fail = () => { try { dependencies.failure(); } catch { /* Diagnostic-only. */ } };
  let started: number;
  try { started = now(); } catch { fail(); return execute(); }
  try { await dependencies.before(); } catch { fail(); }
  try { return await execute(); }
  finally {
    try {
      const elapsed = now() - started;
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 45_000) await dependencies.after();
    } catch { fail(); }
  }
}

export type DeliveryOutcome = { outcome: "ACCEPTED" | "REJECTED" | "UNKNOWN"; providerStatus: number | null };
/** HTTP rejection is safe to classify. Timeouts/socket failures are UNKNOWN,
 * including an Error with a misleading arbitrary status field. */
export function technicalDeliveryOutcome(rejectedHttpStatus: number | null): DeliveryOutcome {
  return rejectedHttpStatus !== null && Number.isInteger(rejectedHttpStatus)
    && rejectedHttpStatus >= 400 && rejectedHttpStatus <= 599
    ? { outcome: "REJECTED", providerStatus: rejectedHttpStatus }
    : { outcome: "UNKNOWN", providerStatus: null };
}

/** Explicit startup grace does not fabricate a completed invocation. UNKNOWN,
 * malformed evidence and failed storage are not an OK service check. */
export async function serviceHealthResponse(read: () => Promise<unknown>) {
  let healthy = false;
  try {
    const value = await read();
    healthy = value !== null && typeof value === "object" && !Array.isArray(value)
      && ["OK", "WARMING_UP"].includes(String((value as { status?: unknown }).status));
  } catch { /* No provider error or private payload reaches the public endpoint. */ }
  return Response.json({ status: healthy ? "OK" : "UNAVAILABLE" }, { status: healthy ? 200 : 503,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
