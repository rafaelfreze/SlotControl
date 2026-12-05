import "server-only";
import { getCoinOpsServiceTenantId, getSupabaseDataSchema } from "../supabase/env";
import { createServiceRoleClient } from "../supabase/service-role";

export function livenessScope() {
  if (getSupabaseDataSchema() !== "coinops"
    || new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").hostname !== "otdfpmsegjxpqrzisfmi.supabase.co")
    throw new Error("COINOPS_JOB_MONITOR_SCOPE_INVALID");
  const tenant = getCoinOpsServiceTenantId();
  if (!tenant) throw new Error("COINOPS_JOB_MONITOR_SCOPE_INVALID");
  return { tenant, service: createServiceRoleClient(1_500) };
}

/** One GET-style RPC, no mutation or business imports; unknown storage fails. */
export async function readControlPlaneHealth() {
  const { tenant, service } = livenessScope();
  const result = await service.rpc("read_operational_job_health", { p_tenant_id: tenant }, { get: true });
  if (result.error || !result.data) throw new Error("COINOPS_JOB_HEALTH_UNAVAILABLE");
  return result.data as unknown;
}
