import { OPERATIONAL_PUSH_BLOCKED_MS, OPERATIONAL_PUSH_FRESH_MS } from "../coinops-notifications/operational-push-policy.ts";

export type WatchdogCheck = { shard_id: string; checked_at: string; shard_state: string;
  healthy_engines: number; paused_engines?: number; recovering_engines: number; reconciling_engines?: number; blocked_engines: number; stale_engines: number };

const OPERATIONALLY_HEALTHY_SHARD_STATES = new Set([
  'HEALTHY',
  'CAPACITY_WARNING',
  'CAPACITY_LIMIT',
]);

/** Capacity pressure is an admission concern; it does not make a running executor unhealthy. */
export function isOperationallyHealthyShard(state: string) {
  return OPERATIONALLY_HEALTHY_SHARD_STATES.has(state);
}

type DashboardIncident = {
  incident_id: string; shard_id: string; engine_id: string | null; account_id: string | null;
  market: string | null; detected_condition: string; severity: string; state_after: string; result: string;
  opened_at: string; last_seen_at: string; resolved_at: string | null;
  engine: { operator_id: string; exchange_account_id: string; executor_shard_id: string; symbol: string;
    environment: string; status: string } | null;
};

export type WatchdogDashboardBlock = {
  id: string; engineId: string | null; shardId: string; market: string | null; code: string; validUntil: number;
};

/** Publish a blocker only with a fresh Watchdog observation of the same episode. */
export function confirmedDashboardBlocks(incidents: DashboardIncident[], checks: WatchdogCheck[],
  operatorId: string, now: number): WatchdogDashboardBlock[] {
  const checksByShard = new Map(checks.map((check) => [check.shard_id, check]));
  return incidents.flatMap((incident) => {
    const check = checksByShard.get(incident.shard_id);
    if (!check || incident.resolved_at || incident.severity !== "CRITICAL"
      || !["OPEN", "BLOCKED_SAFE"].includes(incident.result)) return [];
    const opened = Date.parse(incident.opened_at), seen = Date.parse(incident.last_seen_at), checked = Date.parse(check.checked_at);
    const validUntil = Math.min(seen, checked) + OPERATIONAL_PUSH_FRESH_MS;
    if (![opened, seen, checked].every(Number.isFinite) || seen < checked || checked < opened
      || Math.max(seen, checked) > now + 5_000 || now >= validUntil
      || (incident.result !== "BLOCKED_SAFE" && now - opened < OPERATIONAL_PUSH_BLOCKED_MS)) return [];

    if (incident.engine_id === null) {
      if (incident.account_id !== null || incident.detected_condition !== "EXECUTOR_OFFLINE"
        || incident.state_after !== "OFFLINE" || check.shard_state !== "OFFLINE") return [];
    } else {
      const engine = incident.engine;
      // The Watchdog counts confirmed TP gaps as blocked at the shard level.
      const protectionFailure = incident.state_after === "DEGRADED"
        && ["WATCHDOG_TP_MISSING", "WATCHDOG_DUPLICATE_TP", "WATCHDOG_TP_QUANTITY_MISMATCH"].includes(incident.detected_condition);
      if (!engine || engine.operator_id !== operatorId || engine.exchange_account_id !== incident.account_id
        || engine.executor_shard_id !== incident.shard_id || engine.symbol !== incident.market
        || engine.environment !== "REAL" || engine.status !== "ACTIVE"
        || (incident.state_after !== "BLOCKED" && !protectionFailure)
        || check.shard_state !== "BLOCKED" || check.blocked_engines < 1) return [];
    }
    return [{ id: incident.incident_id, engineId: incident.engine_id, shardId: incident.shard_id,
      market: incident.market, code: incident.detected_condition, validUntil }];
  });
}

/** A prior healthy sample cannot overrule a known, unresolved critical alert. */
export function aggregateWatchdogStatus(enabledIds: string[], checks: WatchdogCheck[],
  criticalAlerts: number, now = Date.now()) {
  const enabled = new Set(enabledIds);
  const rows = checks.filter((row) => enabled.has(row.shard_id));
  const fresh = enabled.size > 0 && rows.length === enabled.size && rows.every((row) => {
    const age = now - Date.parse(row.checked_at);
    return Number.isFinite(age) && age >= -30_000 && age < 3 * 60_000;
  });
  const checkedAt = rows.reduce<string | null>((current, row) =>
    !current || Date.parse(row.checked_at) < Date.parse(current) ? row.checked_at : current, null);
  return { status: !fresh ? 'STALE' : criticalAlerts > 0
    || rows.some((row) => !isOperationallyHealthyShard(row.shard_state)) ? 'ATTENTION' : 'HEALTHY',
  checkedAt, activeCriticalAlerts: criticalAlerts,
  engines: { healthy: rows.reduce((n, row) => n + row.healthy_engines, 0),
    paused: rows.reduce((n, row) => n + (row.paused_engines ?? 0), 0),
    reconciling: rows.reduce((n, row) => n + (row.reconciling_engines ?? 0), 0),
    recovering: rows.reduce((n, row) => n + row.recovering_engines, 0),
    blocked: rows.reduce((n, row) => n + row.blocked_engines, 0),
    stale: rows.reduce((n, row) => n + row.stale_engines, 0) },
  executors: { healthy: rows.filter((row) => isOperationallyHealthyShard(row.shard_state)).length,
    total: enabled.size } };
}
