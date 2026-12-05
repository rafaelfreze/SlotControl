import { executeLiveCoordinatorPartition } from "../execution/live-cron-server";
import { observeOperationalJob } from "../coinops-observability/job-audit";
import { configureScopedCoordinatorClientProvider, createScopedCoordinatorClient } from "./scoped-client";
import { createMachineSessionProvider } from "./scoped-auth-session";

export const COORDINATOR_ADAPTER_PROTOCOL = 2;
type Partition = { product: string; projectRef: string; schema: string; environment: string; tenantId: string; shardId: string };
type Cycle = { scope: Partition; release: string; signal: AbortSignal };
const ORIGIN = "https://otdfpmsegjxpqrzisfmi.supabase.co";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** Scheduling adapter only: strategy, claims, native barrier, financial CAS,
 * reconciliation and recovery all remain in the existing canonical engine. */
export async function createCoordinatorAdapter({ scope, release }: { scope: Partition; release: string }) {
  if (scope.product !== "CoinOps" || scope.projectRef !== "otdfpmsegjxpqrzisfmi" || scope.schema !== "coinops"
    || scope.environment !== "REAL" || !UUID.test(scope.tenantId) || !/^executor-[0-9]{2}$/.test(scope.shardId)
    || !/^[a-f0-9]{40}$/.test(release) || process.env.COINOPS_COORDINATOR_RELEASE !== release
    || process.env.COINOPS_COORDINATOR_MODE !== "LIVE" || process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED !== "true"
    || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.BINANCE_API_KEY || process.env.BINANCE_API_SECRET)
    throw Error("COINOPS_COORDINATOR_BOOTSTRAP_DENIED");
  const publicKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  const session = createMachineSessionProvider({ file: process.env.COINOPS_COORDINATOR_SESSION_PATH ?? "",
    publicKey, role: "coinops_coordinator_writer", tenantId: scope.tenantId, shardId: scope.shardId,
    principalId: process.env.COINOPS_COORDINATOR_PRINCIPAL_ID ?? "" });
  await session.accessToken();
  configureScopedCoordinatorClientProvider(() => ({ url: ORIGIN, anonKey: publicKey,
    tenantId: scope.tenantId, shardId: scope.shardId, accessToken: () => session.accessToken() }));
  process.env.VERCEL_GIT_COMMIT_SHA = release;
  let discovered: readonly string[] | null = null;
  const sameCycle = (cycle: Cycle) => {
    if (cycle.release !== release || cycle.scope.tenantId !== scope.tenantId || cycle.scope.shardId !== scope.shardId)
      throw Error("COINOPS_COORDINATOR_SCOPE_DENIED");
  };
  return {
    protocol: COORDINATOR_ADAPTER_PROTOCOL,
    capabilities: { financialFencing: 1, sharedAuthority: 1, nativeGenerationFencing: 1, scopedDatabaseCredential: 1 },
    observe: async () => { throw Error("COINOPS_COORDINATOR_SHADOW_ADAPTER_REQUIRED"); },
    async assertLiveReadiness(cycle: Cycle) {
      sameCycle(cycle); cycle.signal.throwIfAborted(); discovered = null;
      const result = await createScopedCoordinatorClient(5000).rpc("coordinator_partition_readiness", {
        p_tenant_id: scope.tenantId, p_shard_id: scope.shardId }, { get: true });
      const proof = result.data;
      if (result.error || proof?.protocol !== 1 || proof?.authority_software_protocol !== 1
        || proof?.role !== "coinops_coordinator_writer" || proof?.tenant_id !== scope.tenantId || proof?.shard_id !== scope.shardId
        || proof?.environment !== "REAL" || proof?.enabled_shard !== true
        || !Array.isArray(proof.node_assigned_engine_ids) || proof.node_assigned_engine_ids.some((id: unknown) => typeof id !== "string" || !UUID.test(id))
        || new Set(proof.node_assigned_engine_ids).size !== proof.node_assigned_engine_ids.length
        || proof.node_assigned_engine_count !== proof.node_assigned_engine_ids.length) return false;
      discovered = Object.freeze([...proof.node_assigned_engine_ids]);
      return true;
    },
    async execute(cycle: Cycle) {
      sameCycle(cycle); cycle.signal.throwIfAborted();
      if (!discovered) throw Error("COINOPS_COORDINATOR_PARTITION_DISCOVERY_REQUIRED");
      const ids = discovered; discovered = null;
      if (!ids.length) return { status: "STANDBY" };
      const request = new Request("http://coinops-coordinator.internal/observation");
      const response = await observeOperationalJob(request, "live-execution", () =>
        executeLiveCoordinatorPartition({ executorShardId: scope.shardId, engineIds: ids }, cycle.signal), {
        authorized: () => true, release,
        persist: async observation => {
          const saved = await createScopedCoordinatorClient(5000).rpc("record_coordinator_partition_check", {
            p_tenant_id: scope.tenantId, p_shard_id: scope.shardId,
            p_observation: { invocation_id: observation.invocation_id, release_sha: release,
              started_at: observation.started_at, finished_at: new Date(Date.parse(observation.started_at) + observation.duration_ms).toISOString(),
              duration_ms: observation.duration_ms, timeout_ms: 240_000,
              outcome: observation.outcome === "FAILED" ? "FAILED" : "SUCCEEDED", engine_count: observation.engine_count,
              rss_bytes: observation.rss_bytes, report_counts: observation.report_counts,
              error_codes: observation.error_codes, ...(observation.data_io ? { data_io: observation.data_io } : {}) } });
          if (saved.error) throw Error("COINOPS_COORDINATOR_CHECK_PERSIST_FAILED");
        }, failure: () => console.error(JSON.stringify({ event: "COINOPS_COORDINATOR_AUDIT_UNAVAILABLE", shard: scope.shardId })),
      });
      // The canonical response is summarized, never logged with account IDs,
      // order identities, balances or private operational payloads.
      if (!response.ok) throw Error("COINOPS_COORDINATOR_PARTITION_FAILED");
      return { status: "COMPLETED" };
    },
  };
}
