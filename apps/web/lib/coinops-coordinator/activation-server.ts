import type { createServiceRoleClient } from "../supabase/service-role";
import type { EngineContext } from "../execution/operator-context";
import { getCoinOpsServiceTenantId } from "../supabase/env.ts";
type Service = ReturnType<typeof createServiceRoleClient>;
type Engine = Pick<EngineContext, "trading_engine_id" | "executor_shard_id">;
export function nativeCoordinatorPrimary() {
  if (process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED !== "true") return false;
  if (process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED !== "true") throw Error("COINOPS_COORDINATOR_PRIMARY_NOT_READY");
  return true;
}
/** Called only after the existing authenticated activation gates and capacity
 * reservation. The SQL atomically activates a pristine first cycle and gives
 * it a Node assignment; it never adopts an operating legacy engine. */
export async function activateCoordinatedCycle(service: Service, runId: string, engine: Engine) {
  if (!nativeCoordinatorPrimary()) return service.rpc("activate_robot_v1_live_cycle", { p_run_id: runId });
  if (!engine.executor_shard_id) throw Error("COINOPS_COORDINATOR_SCOPE_DENIED");
  return service.rpc("activate_and_enroll_live_coordinator", { p_run_id: runId,
    p_tenant_id: getCoinOpsServiceTenantId(), p_engine_id: engine.trading_engine_id, p_shard_id: engine.executor_shard_id });
}
/** A retry may read the current assignment but may not manufacture one for a
 * legacy ACTIVE run after the Vercel execution cron has been removed. */
export async function assertCoordinatedActiveRetry(service: Service, runId: string, engine: Engine) {
  if (!nativeCoordinatorPrimary()) return;
  const result = await service.rpc("read_live_coordinator_assignment", { p_scope: {
    tenant_id: getCoinOpsServiceTenantId(), run_id: runId, trading_engine_id: engine.trading_engine_id,
    shard_id: engine.executor_shard_id } });
  if (result.error || !result.data || !["VERCEL", "NODE_COORDINATOR"].includes(result.data.source)
    || result.data.trading_engine_id !== engine.trading_engine_id || result.data.shard_id !== engine.executor_shard_id
    || result.data.tenant_id !== getCoinOpsServiceTenantId()) throw Error("COINOPS_COORDINATOR_ASSIGNMENT_REQUIRED");
}
