import { advanceLiveRun, auditLiveRun, resumeLiveRun } from "./robot-v1-live-server";
import { shardedEngineMap } from "./sharded-engine-map";
import { mayRecoverReadOutage } from "./live-read-recovery";
import { getCoinOpsServiceTenantId, getSupabaseDataSchema } from "../supabase/env";
import { createServiceRoleClient } from "../supabase/service-role";
import { recordVerifiedReadRecovery } from "../coinops-watchdog/watchdog-recovery-audit";
import { liveCronLog } from "./live-cron-log-policy";
import { coordinatorActor, withCoordinatorActor } from "../coinops-coordinator/context";
import { createScopedCoordinatorClient } from "../coinops-coordinator/scoped-client";

const headers = { "cache-control": "no-store" };

/** Optional work partition only. Financial exposure, account budgets and every
 * run's canonical lease remain global/exact in the reconciler. An HTTP caller
 * cannot select this option: existing routes deliberately pass no partition. */
export async function handleLiveCron(request: Request, mode: "EXECUTION" | "MONITOR",
  partition?: { executorShardId: string; engineIds?: readonly string[] }) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`)
    return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers });
  if (process.env.COINOPS_LIVE_CRON_ENABLED !== "true")
    return Response.json({ status: "DISABLED", mode }, { headers });
  if (getSupabaseDataSchema() !== "coinops" || !getCoinOpsServiceTenantId())
    return Response.json({ error: "COINOPS_LIVE_SCHEMA_SCOPE_INVALID" }, { status: 503, headers });
  return executeLivePartition(mode, partition, createServiceRoleClient());
}

/** Internal native entry, never an HTTP route. It requires the restricted
 * machine provider and cannot accept a caller-provided client, role or secret. */
export async function executeLiveCoordinatorPartition(partition: { executorShardId: string; engineIds: readonly string[] }, signal: AbortSignal) {
  if (process.env.COINOPS_COORDINATOR_MODE !== "LIVE" || process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED !== "true"
    || process.env.SUPABASE_SERVICE_ROLE_KEY || getSupabaseDataSchema() !== "coinops"
    || partition.executorShardId !== process.env.COINOPS_COORDINATOR_SHARD_ID)
    throw Error("COINOPS_COORDINATOR_BOOTSTRAP_DENIED");
  return withCoordinatorActor("NODE_COORDINATOR", false,
    () => executeLivePartition("EXECUTION", partition, createScopedCoordinatorClient()), signal);
}

async function executeLivePartition(mode: "EXECUTION" | "MONITOR",
  partition: { executorShardId: string; engineIds?: readonly string[] } | undefined,
  service: ReturnType<typeof createServiceRoleClient>) {
  if (partition && !/^executor-\d{2}$/.test(partition.executorShardId))
    return Response.json({ error: "COINOPS_LIVE_SHARD_SCOPE_INVALID" }, { status: 503, headers });
  if (partition?.engineIds && (partition.engineIds.length > 1000 || new Set(partition.engineIds).size !== partition.engineIds.length
    || partition.engineIds.some(id => !/^[a-f0-9-]{36}$/i.test(id))))
    return Response.json({ error: "COINOPS_LIVE_SHARD_SCOPE_INVALID" }, { status: 503, headers });
  if (partition?.engineIds?.length === 0) return Response.json({ status: "NO_ASSIGNED_ENGINES", mode, reports: [] }, { headers });
  try {
    const operators = await service.from("operators").select("id")
      .eq("tenant_id", getCoinOpsServiceTenantId()).eq("status", "ACTIVE");
    if (operators.error || !operators.data) throw new Error("COINOPS_LIVE_OPERATOR_DISCOVERY_FAILED");
    if (!operators.data.length) return Response.json({ status: "NO_ACTIVE_OPERATORS", mode }, { headers });
    const engineQuery = service.from("trading_engines").select("id,operator_id,exchange_account_id,executor_shard_id")
      .in("operator_id", operators.data.map((operator) => operator.id))
      .eq("environment", "REAL").eq("status", "ACTIVE");
    if (partition?.engineIds) engineQuery.in("id", [...partition.engineIds]);
    const engines = await (partition ? engineQuery.eq("executor_shard_id", partition.executorShardId) : engineQuery);
    if (engines.error || !engines.data) throw new Error("COINOPS_LIVE_ENGINE_DISCOVERY_FAILED");
    if (partition && engines.data.some((engine) => engine.executor_shard_id !== partition.executorShardId))
      throw new Error("COINOPS_LIVE_SHARD_SCOPE_INVALID");
    if (!engines.data.length) return Response.json({ status: "NO_ACTIVE_ENGINES", mode }, { headers });
    const engineShards = new Map(engines.data.map((engine) =>
      [`${engine.operator_id}:${engine.exchange_account_id}:${engine.id}`, engine.executor_shard_id as string]));
    const result = await service.from("robot_v1_live_runs")
      .select("id,asset,status,user_id,operator_id,exchange_account_id,trading_engine_id,symbol,quote_asset")
      .eq("tenant_id", getCoinOpsServiceTenantId()).in("status", ["ACTIVE", "PAUSED"])
      .in("trading_engine_id", engines.data.map((engine) => engine.id))
      .order("trading_engine_id");
    if (result.error || !result.data)
      throw new Error("COINOPS_LIVE_RUN_DISCOVERY_FAILED");
    // Run leases and all decisions remain engine-scoped. A broken account is
    // returned as one failure, never promoted to another account's credential.
    const runCounts = new Map<string, number>();
    for (const run of result.data) runCounts.set(run.trading_engine_id,
      (runCounts.get(run.trading_engine_id) ?? 0) + 1);
    // Four workers per fixed-IP shard preserves Executor01's current budget.
    // A stalled Executor02 owns none of Executor01's execution slots.
    const runs = result.data.map((run) => ({ ...run,
      executor_shard_id: engineShards.get(`${run.operator_id}:${run.exchange_account_id}:${run.trading_engine_id}`) ?? null }));
    const reports = await shardedEngineMap(runs,
      (run) => run.executor_shard_id ?? `unassigned:${run.exchange_account_id}`, 4, async (run) => {
      try {
        if (process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED === "true" && coordinatorActor().signal?.aborted)
          return { ...run, run_id: run.id, status: "DEFERRED", code: "COINOPS_COORDINATOR_DRAIN_REQUESTED" };
        if (!run.executor_shard_id) throw new Error("COINOPS_EXECUTOR_SHARD_REQUIRED");
        if (runCounts.get(run.trading_engine_id) !== 1) throw new Error("COINOPS_LIVE_DUPLICATE_ENGINE_RUN");
        const execute = () => mode === "EXECUTION" ? advanceLiveRun(run.id) : auditLiveRun(run.id);
        const reconciled = process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED === "true"
          ? await withCoordinatorActor(coordinatorActor().actor, mode === "MONITOR", execute)
          : await execute();
        if (mode === "EXECUTION" && reconciled.status === "OK" && run.status === "ACTIVE") {
          const alert = await service.from("robot_v1_live_alerts").select("code,details")
            .eq("trading_engine_id", run.trading_engine_id)
            .eq("exchange_account_id", run.exchange_account_id)
            .eq("alert_key", `LIVE_RUN:${run.id}:CRITICAL`)
            .is("resolved_at", null).maybeSingle();
          if (alert.error) throw new Error("COINOPS_LIVE_RECOVERY_ALERT_LOOKUP_FAILED");
          const protectionRecovery = alert.data?.details?.root_code === alert.data?.code
            && (alert.data?.code === "COINOPS_STRATEGY_PRICE_INVARIANT_FAILED" && alert.data.details.stage === "RECONCILE_ORDERS"
              ? "VERIFIED_GRID_RECOVERY" : alert.data?.code === "COINOPS_LIVE_TP_FILTER_UNPROTECTABLE"
                && alert.data.details.stage === "PROTECT_TP" ? "VERIFIED_TP_FILTER_RECOVERY" : null);
          if (protectionRecovery || mayRecoverReadOutage(run.status, reconciled.status, alert.data?.code ?? null, alert.data?.details)) {
            const resumed = await resumeLiveRun(run.id, run.user_id, run.asset,
              protectionRecovery || "VERIFIED_READ_RECOVERY");
            const recoveryAudit = resumed.recovered_alert_code && resumed.recovered_alert_last_seen_at
              ? await recordVerifiedReadRecovery(service, { shardId: run.executor_shard_id,
                accountId: run.exchange_account_id, engineId: run.trading_engine_id, runId: run.id,
                alertCode: resumed.recovered_alert_code, alertSeenAt: resumed.recovered_alert_last_seen_at,
                action: protectionRecovery || "VERIFIED_READ_RECOVERY" })
              : "AUDIT_FAILED";
            return { ...run, run_id: run.id, ...reconciled,
              status: "RECOVERED", recovery: resumed.status, recovery_audit: recoveryAudit };
          }
        }
        return { ...run, run_id: run.id, ...reconciled };
      } catch (error) {
        const code = error instanceof Error && /^COINOPS_[A-Z0-9_]+$/.test(error.message)
          ? error.message : "COINOPS_LIVE_CRON_FAILED";
        return { ...run, run_id: run.id, status: "FAILED", code };
      }
    }, Math.floor(Date.now() / 60_000));
    const failed = reports.some((item) => item.status === "FAILED" || item.status === "CRITICAL");
    const status = failed ? "PARTIAL_FAILURE" : reports.length ? "COMPLETED" : "NO_ACTIVE_RUNS";
    const summary = { event: "COINOPS_LIVE_CRON", mode, status, reports,
      app_commit_sha: process.env.VERCEL_GIT_COMMIT_SHA ?? null };
    const log = liveCronLog(mode, status, reports, summary.app_commit_sha);
    if (log) {
      if (failed) console.error(JSON.stringify(log));
      else console.info(JSON.stringify(log));
    }
    return Response.json(summary, { status: failed ? 503 : 200, headers });
  } catch (error) {
    const code = error instanceof Error && /^COINOPS_[A-Z0-9_]+$/.test(error.message)
      ? error.message : "COINOPS_LIVE_CRON_FAILED";
    console.error(JSON.stringify({ event: "COINOPS_LIVE_CRON", mode, status: "FAILED", code }));
    return Response.json({ error: code, mode }, { status: 503, headers });
  }
}
