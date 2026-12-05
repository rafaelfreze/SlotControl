import type { DomainRegistry } from "../execution/operator-context.ts";
import type { ReportScope } from "./source-contract.ts";
import type { AuditRow } from "./trigger-audit.ts";

const sources = ["VERCEL", "NODE_COORDINATOR"];
const states = ["LEGACY", "IDLE", "PREPARING", "ACTIVE", "DRAINING"];
const partitionStates = ["OK", "WARMING_UP", "MISSING", "ROOT_FAILURE", "SLOW", "UNKNOWN"];
const dates = ["authority_assigned_at", "authority_lease_expires_at", "authority_native_acked_at", "partition_last_completed_at", "snapshot_at"];
const counts = ["authority_generation", "partition_engine_count", "partition_reported_engine_count"];
const metadata = ["authority_shard_id", "authority_run_id", "authority_enrolled", "authority_state",
  "authority_assigned_source", "authority_pending_source", "authority_effective_source", "authority_lease_matches_run",
  "partition_state", ...dates, ...counts];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const shard = /^executor-[0-9]{2,4}$/;
const object = (value: unknown): value is AuditRow => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const is = (value: unknown, options: string[]) => typeof value === "string" && options.includes(value);
const optional = (value: unknown, validate: (value: unknown) => boolean) => value === null || validate(value);

/** Recheck the registry scope and export only scalar metadata, irrespective
 * of any extra payload present in an RPC response. */
export function validateCoordinatorAuthorityRows(data: unknown, registry: DomainRegistry, scope: ReportScope,
  requested: readonly string[]): AuditRow[] {
  if (!Array.isArray(data) || data.length !== requested.length) throw new Error("COINOPS_REPORT_COORDINATOR_INCOMPLETE");
  const seen = new Set<string>();
  return data.map((value: unknown) => {
    if (!object(value)) throw new Error("COINOPS_REPORT_COORDINATOR_INVALID");
    const engine = registry.engines.find((candidate) => candidate.id === value.trading_engine_id);
    if (!engine || !requested.includes(engine.id) || seen.has(engine.id) || engine.environment !== "REAL"
      || value.tenant_id !== scope.tenantId || value.user_id !== scope.userId || value.product_id !== scope.productId
      || value.operator_id !== registry.operator.id || value.exchange_account_id !== engine.exchange_account_id
      || value.environment !== engine.environment || value.symbol !== engine.symbol || value.asset !== engine.base_asset
      || value.quote_asset !== engine.quote_asset || value.executor_shard_id !== engine.executor_shard_id) {
      throw new Error("COINOPS_REPORT_COORDINATOR_SCOPE_MISMATCH");
    }
    if (!is(value.authority_assigned_source, sources) || !is(value.authority_state, states)
      || typeof value.authority_enrolled !== "boolean" || !timestamp(value.snapshot_at)
      || !optional(value.authority_shard_id, (item) => typeof item === "string" && shard.test(item))
      || !optional(value.authority_run_id, (item) => typeof item === "string" && uuid.test(item))
      || !optional(value.authority_effective_source, (item) => is(item, sources))
      || !optional(value.authority_pending_source, (item) => is(item, sources))
      || !optional(value.authority_lease_matches_run, (item) => typeof item === "boolean")
      || !optional(value.partition_state, (item) => is(item, partitionStates))
      || !dates.every((key) => optional(value[key], timestamp))
      || !counts.every((key) => optional(value[key], (item) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0))) {
      throw new Error("COINOPS_REPORT_COORDINATOR_INVALID");
    }
    seen.add(engine.id);
    return {
      tenant_id: scope.tenantId, product_id: scope.productId, user_id: scope.userId,
      operator_id: registry.operator.id, trading_engine_id: engine.id, exchange_account_id: engine.exchange_account_id,
      asset: engine.base_asset, symbol: engine.symbol, environment: engine.environment, quote_asset: engine.quote_asset,
      executor_shard_id: engine.executor_shard_id, evidence_basis: "CURRENT_PERSISTED_COORDINATOR_METADATA",
      ...Object.fromEntries(metadata.map((key) => [key, value[key]])),
    };
  });
}

export function buildCoordinatorAuthorityAudit(rows: readonly AuditRow[]) {
  const checks = rows.flatMap((row) => {
    const isActive = row.authority_state === "ACTIVE";
    const conflicting = row.authority_enrolled !== (row.authority_state !== "LEGACY")
      || row.authority_enrolled && row.authority_shard_id !== row.executor_shard_id
      || isActive && (row.authority_lease_matches_run !== true
        || !timestamp(row.authority_native_acked_at) || !timestamp(row.authority_lease_expires_at));
    const expired = Date.parse(String(row.authority_lease_expires_at)) <= Date.parse(String(row.snapshot_at));
    const status = conflicting ? "FAIL" : row.authority_state === "IDLE" || isActive && !expired ? "PASS" : "WARNING";
    const base = { trading_engine_id: row.trading_engine_id, environment: "REAL", asset: row.asset };
    const check: AuditRow = { ...base, code: "COORDINATOR_AUTHORITY_METADATA", status,
      expected: "SCOPED_ASSIGNMENT_AND_ACK_FOR_ACTIVE_LEASE", observed: row.authority_state,
      explanation: "Snapshot da atribuição e da confirmação persistida. A evidência descreve somente a autoridade registrada nesse instante." };
    if (row.authority_assigned_source !== "NODE_COORDINATOR") return [check];
    return [check, { ...base, code: "COORDINATOR_PARTITION_LIVENESS",
      status: row.partition_state === "OK" ? "PASS" : is(row.partition_state, ["MISSING", "ROOT_FAILURE", "SLOW"]) ? "FAIL" : "WARNING",
      expected: "RECENT_REPORT_FROM_ASSIGNED_PARTITION", observed: row.partition_state ?? "UNAVAILABLE",
      explanation: "Saúde técnica da partição observada. A reconciliação financeira e a cobertura de TP têm verificações próprias." }];
  });
  return { rows: rows.map((row) => ({ ...row, row_type: "COORDINATOR_AUTHORITY_SNAPSHOT" })), checks };
}
