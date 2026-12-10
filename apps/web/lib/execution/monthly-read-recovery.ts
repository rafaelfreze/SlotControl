import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { monthlyPeriodKey, nextMonthlyResetAt, rankMonthlySlots, type MonthlySlotStatus } from "./monthly-slot-policy.ts";

type Details = { root_code?: unknown; stage?: unknown; read_path?: unknown; http_status?: unknown;
  read_attempts?: unknown; provider_code?: unknown; source?: unknown; metadata_path?: unknown;
  audit_phase?: unknown; audit_reason?: unknown; audit_event_type?: unknown };
type Incident = { alert_key: string; code: string; first_seen_at?: string; last_seen_at: string; details?: Details | null };
export type MonthlyReadRecoveryRun = {
  id: string; product_id: string; tenant_id: string; user_id: string; operator_id: string;
  exchange_account_id: string; trading_engine_id: string; asset: string; quote_asset: string; symbol: string;
  status: string; previous_run_id: string | null; last_reconciled_at: string | null;
  config_snapshot: Record<string, unknown>; slot_count?: number | null; config_version?: number;
  gain_rate?: number | string; entry_regime?: string; entry_spacing?: number | string;
  ath_period_key?: string | null; ath_transition_key?: string | null; anchor_price?: number | string;
};

const CODE = "COINOPS_LIVE_LEDGER_READ_FAILED";
const ENGINE = "93f1b53c-e0c8-4a56-8dce-91a65a41fd71";
const RUN = "13a9cd2a-efed-4239-9c58-a6673d5b3322";
const FIRST = "2026-12-10T21:35:37.315458+00:00";
const LAST = "2026-12-10T21:35:37.234+00:00";
const FAIL = "COINOPS_LIVE_MONTHLY_READ_RECOVERY_UNPROVEN";
const fail = (): never => { throw new Error(FAIL); };

/** Candidate only, never a transient classification or permission to retry a
 * provider failure. Scope and twice-current financial proof are mandatory. */
export function isCapturedMonthlyReadRecovery(code: string | null, details?: Details | null): boolean {
  return code === CODE && details?.root_code === CODE && details.stage === "ATH_TRANSITION"
    && details.read_path === "ledger/monthly_gains" && details.http_status === 409
    && details.read_attempts === 1 && details.source === "ENGINE"
    && (details.provider_code === undefined || details.provider_code === null)
    && details.metadata_path === undefined && details.audit_phase === undefined
    && details.audit_reason === undefined && details.audit_event_type === undefined;
}

/** One captured legacy episode. A recurrence or another account cannot inherit
 * this compatibility path, even if its public diagnostics happen to match. */
export function assertCapturedMonthlyReadScope(run: MonthlyReadRecoveryRun, incident: Incident): void {
  if (!isCapturedMonthlyReadRecovery(incident.code, incident.details)
    || run.id !== RUN || run.trading_engine_id !== ENGINE
    || run.product_id !== "162a3e3f-d994-4e74-90db-ae666924c77f"
    || run.tenant_id !== "371dbf6e-2ce4-4bfe-9e15-3a25f2905607"
    || run.user_id !== "6ecc0b31-97f1-4cbd-890e-17863cbcd7c6"
    || run.operator_id !== "d508bb3e-5a1d-4579-bd7a-de171c118d25"
    || run.exchange_account_id !== "bd53d78d-9dd2-4401-8e03-3fbafe7c1198"
    || run.asset !== "BTC" || run.quote_asset !== "USDT" || run.symbol !== "BTCUSDT"
    || incident.alert_key !== `LIVE_RUN:${RUN}:CRITICAL`
    || incident.first_seen_at !== FIRST || incident.last_seen_at !== LAST
    || run.status !== "ACTIVE" || run.previous_run_id !== null || run.slot_count !== 25) fail();
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || typeof value === "number" && !Number.isFinite(value)) return fail();
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

/** PostgreSQL JSONB may omit zero milliseconds in the persisted calendar
 * boundary. Only that representation difference is equivalent: preserve every
 * other goal field, including the original anchor, and hash the raw snapshot. */
function sameCurrentGoal(stored: unknown, current: unknown): boolean {
  if (isDeepStrictEqual(stored, current)) return true;
  if (!stored || !current || typeof stored !== "object" || typeof current !== "object"
    || Array.isArray(stored) || Array.isArray(current)) return false;
  const saved = stored as Record<string, unknown>, goal = current as Record<string, unknown>;
  const boundary = (value: unknown) => typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
  return boundary(saved.nextPeriodAt) && boundary(goal.nextPeriodAt)
    && Date.parse(saved.nextPeriodAt as string) === Date.parse(goal.nextPeriodAt as string)
    && isDeepStrictEqual({ ...saved, nextPeriodAt: goal.nextPeriodAt }, goal);
}

/** Current canonical monthly facts only. The caller separately re-reads run
 * configuration and proves exchange/TP/dispatches/caps under its existing lease,
 * then compares two independent proofs before the ordinary incident CAS. No
 * historical cause is inferred from a missing provider code or a successful GET. */
export function monthlyReadRecoveryProof(run: MonthlyReadRecoveryRun, incident: Incident,
  statuses: readonly MonthlySlotStatus[], now = Date.now()): string {
  try {
    assertCapturedMonthlyReadScope(run, incident);
    const reconciled = Date.parse(run.last_reconciled_at ?? "");
    const seen = Math.max(Date.parse(incident.first_seen_at!), Date.parse(incident.last_seen_at));
    if (!Number.isFinite(now) || !Number.isFinite(reconciled) || reconciled <= seen
      || reconciled > now || now - reconciled > 150_000 || statuses.length !== 25) return fail();
    const period = monthlyPeriodKey(new Date(now));
    const ordered = [...statuses].sort((a, b) => a.physicalSlotNumber - b.physicalSlotNumber);
    const target = ordered[0]?.monthlyGainTarget, goal = ordered[0]?.goal;
    if (run.ath_period_key !== period || !sameCurrentGoal(run.config_snapshot.slot_goal_state ?? null, goal ?? null)) return fail();
    if (goal && (goal.policy !== "CUMULATIVE_LIFETIME_V1" || goal.period !== period
      || !Number.isFinite(Date.parse(goal.anchorAt)) || monthlyPeriodKey(goal.anchorAt) > period
      || !Number.isSafeInteger(goal.cycleMonth) || goal.cycleMonth < 1
      || !Number.isSafeInteger(goal.target) || goal.target < 1 || goal.target !== target
      || !Number.isSafeInteger(goal.nextTarget) || goal.nextTarget < goal.target
      || !Number.isSafeInteger(goal.monthlyTarget) || goal.monthlyTarget < 1
      || goal.nextPeriodAt !== nextMonthlyResetAt(new Date(now)))) return fail();
    for (const [index, row] of ordered.entries()) {
      const counts = [row.lifetimeGainCount, row.monthlyGainCount, row.marketGainCount,
        row.manualGainCount, row.monthlyMarketGainCount, row.monthlyManualGainCount];
      if (row.physicalSlotNumber !== index + 1 || row.physicalSlotId !== `REAL:${ENGINE}:${index + 1}`
        || row.periodKey !== period || row.timezone !== "America/Campo_Grande"
        || row.monthlyGainTarget !== target || !isDeepStrictEqual(row.goal, goal)
        || counts.some(value => !Number.isSafeInteger(value) || Number(value) < 0)
        || Number(row.monthlyGainCount) > row.lifetimeGainCount
        || Number(row.marketGainCount) + Number(row.manualGainCount) !== row.lifetimeGainCount
        || Number(row.monthlyMarketGainCount) + Number(row.monthlyManualGainCount) !== row.monthlyGainCount) return fail();
    }
    // Reuse the canonical eligibility/rank rules instead of reproducing them.
    const expected = rankMonthlySlots("BTC", new Date(now), ordered, target, 25, "MONTHLY_GAINS_V1", goal);
    if (!isDeepStrictEqual(expected, ordered)) return fail();
    const configuration = { snapshot: run.config_snapshot, version: run.config_version, gain: run.gain_rate,
      regime: run.entry_regime, spacing: run.entry_spacing, period: run.ath_period_key,
      transition: run.ath_transition_key, anchor: run.anchor_price, slot_count: run.slot_count };
    return createHash("sha256").update(canonical({ policy: "CAPTURED_MONTHLY_READ_CURRENT_PROOF_V1",
      run_id: run.id, engine_id: run.trading_engine_id, configuration, statuses: ordered })).digest("hex");
  } catch { return fail(); }
}
