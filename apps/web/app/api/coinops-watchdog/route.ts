import { NextResponse } from "next/server";
import { getCoinOpsServiceTenantId, getSupabaseDataSchema } from "@/lib/supabase/env";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { aggregateWatchdogStatus, confirmedDashboardBlocks, type WatchdogDashboardBlock } from "@/lib/coinops-watchdog/watchdog-status";
import { OPERATIONAL_PUSH_FRESH_MS } from "@/lib/coinops-notifications/operational-push-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

export async function GET() {
  if (getSupabaseDataSchema() !== "coinops" || !getCoinOpsServiceTenantId())
    return NextResponse.json({ error: "COINOPS_WATCHDOG_SCOPE_INVALID" }, { status: 503, headers });
  const user = (await createClient().auth.getUser()).data.user;
  if (!user) return NextResponse.json({ error: "AUTH_REQUIRED" }, { status: 401, headers });
  const service = createServiceRoleClient();
  const operator = await service.from("operators").select("id").eq("tenant_id", getCoinOpsServiceTenantId())
    .eq("user_id", user.id).eq("status", "ACTIVE").maybeSingle();
  if (operator.error || !operator.data)
    return NextResponse.json({ error: "ADMIN_REQUIRED" }, { status: 403, headers });
  const [shards, checks, incidents, reliability, criticalAlerts] = await Promise.all([
    service.from("executor_shards").select("id").eq("enabled", true),
    service.from("watchdog_checks").select("shard_id,checked_at,shard_state,healthy_engines,paused_engines,recovering_engines,reconciling_engines,blocked_engines,stale_engines"),
    service.from("watchdog_incidents")
      .select("incident_id,shard_id,market,detected_condition,result,opened_at,resolved_at")
      .order("opened_at", { ascending: false }).limit(1),
    service.rpc("trading_reliability_summary", { p_operator_id: operator.data.id,
      p_since: new Date(Date.now() - 24 * 60 * 60_000).toISOString() }),
    service.from("robot_v1_live_alerts").select("id", { count: "exact", head: true })
      .eq("tenant_id", getCoinOpsServiceTenantId()).eq("operator_id", operator.data.id)
      .eq("severity", "CRITICAL").is("resolved_at", null),
  ]);
  if (shards.error || checks.error || incidents.error || reliability.error || criticalAlerts.error)
    return NextResponse.json({ error: "COINOPS_WATCHDOG_READ_FAILED" }, { status: 503, headers });
  const enabledIds = (shards.data ?? []).map((item) => item.id);
  const readings = (checks.data ?? []).filter((check) => enabledIds.includes(check.shard_id));
  const needsInvestigation = readings.filter((check) => ["BLOCKED", "OFFLINE"].includes(check.shard_state));
  let blockingIncidents: WatchdogDashboardBlock[] = [];
  if (needsInvestigation.length > 0) {
    const evidence = await service.from("watchdog_incidents")
      .select("incident_id,shard_id,engine_id,account_id,market,detected_condition,severity,state_after,result,opened_at,last_seen_at,resolved_at,engine:trading_engines!watchdog_incidents_engine_id_fkey(operator_id,exchange_account_id,executor_shard_id,symbol,environment,status)")
      .in("shard_id", needsInvestigation.map((check) => check.shard_id))
      .eq("severity", "CRITICAL").in("state_after", ["BLOCKED", "DEGRADED", "OFFLINE"]).in("result", ["OPEN", "BLOCKED_SAFE"])
      .is("resolved_at", null).gte("last_seen_at", new Date(Date.now() - OPERATIONAL_PUSH_FRESH_MS).toISOString())
      .order("last_seen_at", { ascending: false });
    if (evidence.error) return NextResponse.json({ error: "COINOPS_WATCHDOG_READ_FAILED" }, { status: 503, headers });
    blockingIncidents = confirmedDashboardBlocks((evidence.data ?? []) as unknown as Parameters<typeof confirmedDashboardBlocks>[0],
      needsInvestigation, operator.data.id, Date.now());
  }
  return NextResponse.json({ ...aggregateWatchdogStatus(enabledIds, readings, criticalAlerts.count ?? 0),
  blockingIncidents, lastIncident: incidents.data?.[0] ?? null,
  autoRecoveries24h: reliability.data?.watchdogRecoveries ?? 0, reliability: reliability.data }, { headers });
}
