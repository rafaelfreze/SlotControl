import type { AssetHealthCadence, AssetHealthDashboard } from "./types";

export const DAILY_ASSET_HEALTH_WINDOW_MS = 24 * 60 * 60_000;
const SCHEDULED_COLLECTION_OFFSET_MS = (12 * 60 + 7) * 60_000; // 12:07 UTC
const COLLECTION_GROUPS: readonly AssetHealthCadence[] = ["FAST", "STRUCTURAL", "DEVELOPMENT"];
export type CollectorTrigger = "SCHEDULED" | "MANUAL";

export type CollectorState = {
  last_run_at: string | null; last_success_at: string | null; status: string;
  cadence_completed_at: Partial<Record<AssetHealthCadence, string>>;
  source_failures?: number; watchdog_checked_at?: string | null; watchdog_status?: string | null;
};
/** Observe every minute, persist transitions immediately and a bounded liveness checkpoint.
 * Snapshot freshness still comes from last_success_at, never this observation. */
export function shouldPersistCollectorObservation(state: CollectorState, status: string, now: Date) {
  const last = Date.parse(state.watchdog_checked_at ?? "");
  return state.watchdog_status !== status || !Number.isFinite(last)
    || last > now.getTime() || now.getTime() - last >= DAILY_ASSET_HEALTH_WINDOW_MS;
}

function startOfUtcDay(instant: number) {
  return Math.floor(instant / DAILY_ASSET_HEALTH_WINDOW_MS) * DAILY_ASSET_HEALTH_WINDOW_MS;
}

/** An incomplete UTC day is collected as a single batch. ADMIN refresh uses the same lease/cooldown. */
export function dueCadences(state: Pick<CollectorState, "cadence_completed_at"> | null, now: Date,
  trigger: CollectorTrigger = "SCHEDULED"): AssetHealthCadence[] {
  const at = now.getTime();
  const day = startOfUtcDay(at);
  const completed = COLLECTION_GROUPS.every((key) => {
    const last = Date.parse(state?.cadence_completed_at?.[key] ?? "");
    return last >= day && last <= at;
  });
  return trigger === "MANUAL" || !completed ? [...COLLECTION_GROUPS] : [];
}

export function collectorStatus(state: CollectorState | null, now: Date): AssetHealthDashboard["collector"] {
  const last = Date.parse(state?.last_success_at ?? "");
  const age = now.getTime() - last;
  return {
    status: !state?.last_run_at ? "NOT_RUN" : !Number.isFinite(last) || age >= DAILY_ASSET_HEALTH_WINDOW_MS || age < 0 ? "STALE"
      : state.status === "FAILED" || state.status === "DEGRADED" ? "FAILED" : "HEALTHY",
    lastRunAt: state?.last_success_at ?? null,
    nextExpectedAt: Number.isFinite(last)
      ? new Date(startOfUtcDay(last) + DAILY_ASSET_HEALTH_WINDOW_MS + SCHEDULED_COLLECTION_OFFSET_MS).toISOString() : null,
  };
}
export function historyDays(value: string | null): 30 | 90 | 365 {
  return value === "90" ? 90 : value === "365" ? 365 : 30;
}
