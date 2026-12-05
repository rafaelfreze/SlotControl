import { randomUUID } from "node:crypto";
import { closeDataIoScope, createDataIoScope, runWithDataIoScope, type DataIoSummary } from "../supabase/data-io-telemetry.ts";

export const OPERATIONAL_JOBS = ["live-execution", "live-monitor", "coinops-watchdog", "coinops-capacity", "coinops-push"] as const;
export type OperationalJob = typeof OPERATIONAL_JOBS[number];
const REPORT_STATUSES = new Set(["OK", "PASS", "FAILED", "CRITICAL", "RECOVERED", "RESTARTED", "RETRY",
  "BUSY_OR_INACTIVE", "LEASE_BUSY", "INACTIVE", "ACTIVE", "PAUSED", "BLOCKED_SAFE", "RECOVERING",
  "HEALTHY", "DEGRADED", "STALE", "OFFLINE", "UNKNOWN"]);
const CODE = /^(?:COINOPS|WATCHDOG|EXECUTOR)_[A-Z0-9_]{1,100}$/;
export type JobAudit = {
  invocation_id: string; job_name: OperationalJob; release_sha: string | null; started_at: string;
  duration_ms: number; rss_bytes: number; http_status: number;
  outcome: "SUCCEEDED" | "FAILED" | "DEGRADED" | "DISABLED";
  engine_count: number | null; report_counts: Record<string, number>; error_codes: string[];
  data_io?: DataIoSummary;
};
type Dependencies = {
  authorized: (request: Request) => boolean;
  persist: (observation: JobAudit) => Promise<void>;
  failure: () => void;
  now?: () => number; rss?: () => number; uuid?: () => string; release?: string;
};
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const bounded = (value: number, max: number) => Number.isFinite(value) ? Math.min(max, Math.max(0, Math.floor(value))) : 0;

/** Extract counts/codes only. Identity, messages, URLs, account balances and order
 * payloads never enter this diagnostic record. The financial ledger is unchanged. */
export function summarizeJobResponse(value: unknown) {
  const body = object(value), counts: Record<string, number> = {}, codes = new Set<string>();
  const code = (value: unknown) => { if (typeof value === "string" && CODE.test(value) && codes.size < 16) codes.add(value); };
  code(body?.error);
  code(body?.code);
  const reports = Array.isArray(body?.reports) ? body.reports.slice(0, 10_000) : [];
  for (const value of reports) {
    const report = object(value);
    const status = typeof report?.status === "string" && REPORT_STATUSES.has(report.status) ? report.status : "UNKNOWN";
    counts[status] = (counts[status] ?? 0) + 1;
    code(report?.code);
  }
  return { engine_count: Array.isArray(body?.reports) ? reports.length : null, report_counts: counts, error_codes: [...codes].sort(),
    degraded: body?.status === "PARTIAL_FAILURE" || body?.status === "DEGRADED" || body?.ok === false,
    disabled: body?.status === "DISABLED" };
}

/** Exactly one execution. Diagnostics must never retry trading, alter the
 * response, suppress its error, or persist unauthenticated requests. */
export async function observeOperationalJob(request: Request, job: OperationalJob,
  execute: () => Promise<Response>, dependencies: Dependencies): Promise<Response> {
  if (!dependencies.authorized(request)) return execute();
  const now = dependencies.now ?? Date.now, rss = dependencies.rss ?? (() => process.memoryUsage().rss);
  const failure = () => { try { dependencies.failure(); } catch { /* Logging cannot alter trading either. */ } };
  let started: number, invocation: string;
  try { started = now(); invocation = (dependencies.uuid ?? randomUUID)(); }
  catch { failure(); return execute(); }
  let response: Response | null = null, executionError: unknown, threw = false;
  let dataScope: ReturnType<typeof createDataIoScope> | null = null;
  try { dataScope = createDataIoScope(); } catch { failure(); }
  try { response = await (dataScope ? runWithDataIoScope(dataScope, execute) : execute()); }
  catch (error) { executionError = error; threw = true; }
  let dataIo: DataIoSummary | null = null;
  try { if (dataScope) dataIo = closeDataIoScope(dataScope); } catch { failure(); }
  try {
    const finished = now(), residentBytes = rss();
    let summary = summarizeJobResponse(null);
    if (response) {
      try { summary = summarizeJobResponse(await response.clone().json()); }
      catch { summary.error_codes = ["COINOPS_JOB_SUMMARY_UNAVAILABLE"]; }
    } else {
      const code = executionError instanceof Error && CODE.test(executionError.message)
        ? executionError.message : "COINOPS_JOB_UNHANDLED";
      summary.error_codes = [code];
    }
    const httpStatus = response?.status ?? 500;
    await dependencies.persist({ invocation_id: invocation, job_name: job,
      release_sha: dependencies.release && /^[a-f0-9]{40}$/i.test(dependencies.release) ? dependencies.release.toLowerCase() : null,
      started_at: new Date(started).toISOString(), duration_ms: bounded(finished - started, 900_000),
      rss_bytes: bounded(residentBytes, 64 * 1024 ** 3), http_status: httpStatus,
      outcome: httpStatus >= 400 || threw ? "FAILED" : summary.disabled ? "DISABLED" : summary.degraded ? "DEGRADED" : "SUCCEEDED",
      engine_count: summary.engine_count, report_counts: summary.report_counts, error_codes: summary.error_codes,
      ...(dataIo ? { data_io: dataIo } : {}) });
  } catch { failure(); }
  if (threw) throw executionError;
  return response!;
}
