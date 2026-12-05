import assert from "node:assert/strict";
import test from "node:test";
import type { DomainRegistry } from "../execution/operator-context.ts";
import { buildAuditReport } from "./report-engine.ts";
import { buildReportPackage } from "./report-package.ts";
import { buildCoordinatorAuthorityAudit, validateCoordinatorAuthorityRows } from "./coordinator-authority-audit.ts";

const id = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const scope = { tenantId: id(1), productId: id(2), userId: id(3) };
const now = "2026-12-05T19:59:30.000Z";
const registry: DomainRegistry = {
  operator: { id: id(4), tenant_id: scope.tenantId, user_id: scope.userId, product_id: scope.productId,
    status: "ACTIVE", kill_switch: false },
  accounts: [{ id: id(5), operator_id: id(4), display_name: "Fixture", status: "ACTIVE", kill_switch: false, is_legacy_default: false }],
  engines: [6, 7].map((suffix) => ({ id: id(suffix), operator_id: id(4), exchange_account_id: id(5),
    environment: "REAL", base_asset: "SOL", symbol: "SOLBRL", quote_asset: "BRL", executor_shard_id: suffix === 6 ? "executor-01" : "executor-02",
    status: "ACTIVE", kill_switch: false, legacy_compatible: false, hard_cap_quote: 100 })),
};
const raw = registry.engines.map((engine) => ({
  ...engine, asset: engine.base_asset, trading_engine_id: engine.id, tenant_id: scope.tenantId, product_id: scope.productId, user_id: scope.userId,
  authority_shard_id: engine.executor_shard_id, authority_run_id: id(8), authority_enrolled: true, authority_state: "ACTIVE",
  authority_assigned_source: "NODE_COORDINATOR", authority_pending_source: null, authority_effective_source: "NODE_COORDINATOR",
  authority_lease_matches_run: true, authority_assigned_at: "2026-12-05T19:00:00Z", authority_lease_expires_at: "2026-12-05T20:01:30Z",
  authority_native_acked_at: now, snapshot_at: now, authority_generation: 5, partition_engine_count: 1,
  partition_state: engine.id === id(6) ? "OK" : "MISSING", partition_last_completed_at: null, partition_reported_engine_count: null,
  owner_id: "UNEXPORTABLE_OWNER", handle: "UNEXPORTABLE_HANDLE", handle_sha256: "UNEXPORTABLE_HASH",
}));

test("report v34 exports only scoped current authority and partition diagnostics through CSV and JSON", () => {
  const evidence = validateCoordinatorAuthorityRows(raw, registry, scope, [id(6), id(7)]);
  assert.ok(!JSON.stringify(evidence).includes("UNEXPORTABLE"));
  const input = { registry, scope, generatedAt: now, warnings: [], incompleteSources: [], sources: { coordinator_authority: evidence } };
  const filters = { start: "2026-11-01T00:00:00Z", end: "2026-11-15T00:00:00Z", assets: ["SOL" as const],
    environments: ["REAL" as const], exchangeAccountId: id(5), tradingEngineId: id(6) };
  const report = buildAuditReport(input, filters);
  assert.equal(report.datasets.engine_isolation.length, 1);
  assert.equal(report.datasets.engine_isolation[0]?.authority_generation, 5);
  assert.equal(report.datasets.engine_isolation[0]?.snapshot_at, now);
  assert.ok(report.datasets.checks.some((row) => row.code === "COORDINATOR_AUTHORITY_METADATA" && row.status === "PASS"));
  const pack = buildReportPackage(report, filters, now);
  assert.equal(pack.manifest.report_version, 34);
  const csv = pack.files.find((file) => file.name === "ENGINE_ISOLATION.csv")!.content;
  const json = pack.files.find((file) => file.name === "AUDITORIA_COMPLETA.json")!.content;
  assert.match(csv, /authority_native_acked_at/);
  assert.match(csv, /COORDINATOR_AUTHORITY_SNAPSHOT/);
  assert.match(json, /CURRENT_PERSISTED_COORDINATOR_METADATA/);
  assert.ok(!csv.includes("UNEXPORTABLE") && !json.includes("UNEXPORTABLE") && !csv.includes(id(7)));
});

test("report rejects foreign or partial rows and preserves per-partition warning and failure semantics", () => {
  for (const input of [[raw[0]], [raw[0], raw[0]], [raw[0], { ...raw[1], tenant_id: id(50) }],
    [raw[0], { ...raw[1], authority_lease_expires_at: { private: "value" } }]]) {
    assert.throws(() => validateCoordinatorAuthorityRows(input, registry, scope, [id(6), id(7)]), /COINOPS_REPORT_COORDINATOR/);
  }
  const rows = validateCoordinatorAuthorityRows(raw, registry, scope, [id(6), id(7)]);
  const audit = buildCoordinatorAuthorityAudit([rows[0]!, { ...rows[1], authority_lease_matches_run: false }]);
  assert.deepEqual(audit.checks.map((row) => row.status), ["PASS", "PASS", "FAIL", "FAIL"]);
});
