import { randomUUID } from "node:crypto";
import type { createServiceRoleClient } from "../supabase/service-role";
import { getCoinOpsServiceTenantId } from "../supabase/env.ts";
import { installLiveCoordinatorBarrier } from "../execution/live-executor-transport.ts";
import { authorityScope, coordinatorActor, coordinatorAuthority, setCoordinatorAuthority,
  type CoordinatorAuthority } from "./context.ts";

type Service = ReturnType<typeof createServiceRoleClient>;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function validateCoordinatorAuthority(value: unknown, scope: Record<string, unknown>, handle: unknown): CoordinatorAuthority {
  const row = value as CoordinatorAuthority;
  if (!row || !/^[a-f0-9]{64}$/.test(String(handle)) || !Number.isSafeInteger(Number(row.generation)) || Number(row.generation) < 1
    || !uuid.test(row.owner_id ?? "") || !Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now()
    || ["run_id", "tenant_id", "trading_engine_id", "shard_id", "owner_id", "source", "control"]
      .some(key => row[key as keyof CoordinatorAuthority] !== scope[key]))
    throw Error("COINOPS_COORDINATOR_AUTHORITY_INVALID");
  return { run_id: row.run_id, tenant_id: row.tenant_id, trading_engine_id: row.trading_engine_id, shard_id: row.shard_id,
    owner_id: row.owner_id, source: row.source, control: row.control,
    generation: Number(row.generation), expires_at: row.expires_at, handle: String(handle) };
}

/** No financial step is retried. An uncertain acquisition without its secret
 * must expire; it never fetches or guesses the new writer's opaque handle. */
export async function claimCoordinatedRun(service: Service, runId: string) {
  coordinatorActor().signal?.throwIfAborted();
  const lookup = await service.from("robot_v1_live_runs").select("*").eq("id", runId)
    .eq("tenant_id", getCoinOpsServiceTenantId()).maybeSingle();
  if (lookup.error) throw Error("COINOPS_COORDINATOR_RUN_UNAVAILABLE");
  if (!lookup.data || !["ACTIVE", "PAUSED"].includes(lookup.data.status)) return { legacy: false as const, run: null };
  const run = lookup.data;
  const engine = await service.from("trading_engines").select("executor_shard_id")
    .eq("id", run.trading_engine_id).eq("operator_id", run.operator_id)
    .eq("exchange_account_id", run.exchange_account_id).eq("environment", "REAL").single();
  if (engine.error || !/^executor-[0-9]{2,}$/.test(engine.data?.executor_shard_id))
    throw Error("COINOPS_COORDINATOR_SCOPE_DENIED");
  const base = { tenant_id: run.tenant_id, run_id: run.id, trading_engine_id: run.trading_engine_id,
    shard_id: engine.data.executor_shard_id };
  const assignment = await service.rpc("read_live_coordinator_assignment", { p_scope: base });
  if (assignment.error) throw Error("COINOPS_COORDINATOR_ASSIGNMENT_UNAVAILABLE");
  const actor = coordinatorActor();
  if (!assignment.data) {
    if (actor.actor === "NODE_COORDINATOR" || process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED === "true")
      throw Error("COINOPS_COORDINATOR_ASSIGNMENT_REQUIRED");
    return { legacy: true as const, run: null };
  }
  if (assignment.data.state === "DRAINING" || !actor.control && assignment.data.source !== actor.actor)
    return { legacy: false as const, run: null };
  const scope = { ...base, owner_id: randomUUID(), source: actor.actor, control: actor.control };
  const acquired = await service.rpc("live_coordinator_authority", { p_action: "ACQUIRE", p_scope: scope });
  if (acquired.error) throw Error("COINOPS_COORDINATOR_ACQUIRE_FAILED");
  if (!acquired.data) return { legacy: false as const, run: null };
  const authority = validateCoordinatorAuthority(acquired.data, scope, acquired.data.handle);
  setCoordinatorAuthority(authority);
  try {
    await installLiveCoordinatorBarrier(run);
    const asserted = await service.rpc("live_coordinator_authority", { p_action: "ASSERT", p_scope: authorityScope(authority),
      p_handle: authority.handle });
    if (asserted.error || !asserted.data || asserted.data.state !== "ACTIVE") throw Error("COINOPS_COORDINATOR_NATIVE_ACK_REQUIRED");
    validateCoordinatorAuthority(asserted.data, authorityScope(authority), authority.handle);
    // The pre-claim lookup is discovery only. The previous writer may have
    // reconciled fills, paused or rolled over while this claim waited in SQL.
    const current = await service.from("robot_v1_live_runs").select("*").eq("id", runId).eq("tenant_id", base.tenant_id)
      .eq("trading_engine_id", base.trading_engine_id).eq("lease_owner", authority.owner_id).single();
    if (current.error || !current.data || Date.parse(current.data.lease_until) !== Date.parse(authority.expires_at)
      || !["ACTIVE", "PAUSED"].includes(current.data.status)) throw Error("COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST");
    return { legacy: false as const, run: current.data };
  } catch (error) {
    // Metadata release is not reconciliation. An uncertain native pending stays
    // durable and must be resolved before the next generation can dispatch.
    try {
      await service.rpc("live_coordinator_authority", { p_action: "RELEASE", p_scope: authorityScope(authority),
        p_handle: authority.handle, p_reconciled: false });
    } finally { setCoordinatorAuthority(null); }
    throw error;
  }
}
export async function renewCoordinatedRun(service: Service, runId: string): Promise<string | null> {
  const authority = coordinatorAuthority();
  if (!authority) return null;
  if (authority.run_id !== runId) throw Error("COINOPS_COORDINATOR_SCOPE_DENIED");
  const result = await service.rpc("live_coordinator_authority", { p_action: "RENEW", p_scope: authorityScope(authority),
    p_handle: authority.handle });
  if (result.error || !result.data || result.data.state !== "ACTIVE") throw Error("COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST");
  setCoordinatorAuthority(validateCoordinatorAuthority(result.data, authorityScope(authority), authority.handle));
  return result.data.expires_at as string;
}
export async function releaseCoordinatedRun(service: Service, runId: string, outcome: string | null, reconciled: boolean) {
  const authority = coordinatorAuthority();
  if (!authority) return false;
  if (authority.run_id !== runId) throw Error("COINOPS_COORDINATOR_SCOPE_DENIED");
  const result = await service.rpc("live_coordinator_authority", { p_action: "RELEASE", p_scope: authorityScope(authority),
    p_handle: authority.handle, p_outcome: outcome, p_reconciled: reconciled });
  if (result.error || !result.data || result.data.owner_id !== null) throw Error("COINOPS_COORDINATOR_RELEASE_FAILED");
  setCoordinatorAuthority(null);
  return true;
}
