import assert from "node:assert/strict";
import test from "node:test";
import { auditLevelPoolCheckpoints, levelPoolAllocationAudit } from "./level-pool-audit.ts";
import { buildAuditReport } from "./report-engine.ts";
import { buildReportPackage } from "./report-package.ts";

const at = "2026-12-24T12:00:00Z", policy = "UNCOMMITTED_LEVEL_POOL_V1";
function fixture() {
  const checkpoint = { policy: "MONTHLY_GAINS_V1", level_pool_policy: policy, plan_id: "a".repeat(64),
    period: "2026-12", committed_at: at, assignments: [
      { id: "eligible", slotNumber: 2, previousPrice: 90, price: 100, rank: 1, sourceId: "held", sourceOrigin: "REENTRY" },
      { id: "held", slotNumber: 1, previousPrice: 100, price: 90, rank: null, sourceId: "eligible", sourceOrigin: "GRID", goalHeld: true },
    ] };
  return { robot_v1_live_runs: [{ id: "run", asset: "SOL", symbol: "SOLUSDT", status: "ACTIVE", created_at: at,
    trading_engine_id: "engine", exchange_account_id: "account", config_snapshot: {
      entry_priority_policy: "MONTHLY_GAINS_V1", entry_level_pool_policy: policy, entry_priority_checkpoint: checkpoint,
      entry_price_sources: { held: { run_id: "run", engine_id: "engine", slot_id: "held", source_slot_id: "eligible",
        price: 90, source_origin: "GRID", plan_id: checkpoint.plan_id, goal_held_level: true } } } }],
    robot_v1_live_slots: [{ id: "held", run_id: "run", slot_number: 1, entry_state: "CLOSED", operation_sequence: 7,
      target_buy_price: 90, entry_reference_price: 90, position_quantity: 0 }],
    robot_v1_live_orders: [{ id: "buy", run_id: "run", slot_id: "held", side: "BUY", status: "FILLED", price: 100,
      executed_quantity: 1, cumulative_quote: 100, created_at: at }],
    robot_v1_live_fills: [{ id: "fill", order_id: "buy", price: 100, quantity: 1, quote_quantity: 100, filled_at: at }],
    robot_v1_live_events: [{ id: "allocation", run_id: "run", event_type: "ENTRY_PRIORITY_ALLOCATED", details: checkpoint, observed_at: at }] };
}
const filters = { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z", assets: ["SOL" as const], environments: ["REAL" as const] };

test("v35 exports guarded future levels separately from immutable historical fills in CSV and JSON", () => {
  const sources = fixture(), before = structuredClone(sources);
  const report = buildAuditReport({ sources, generatedAt: at, scope: { tenantId: "t", userId: "u" }, warnings: [], incompleteSources: [] }, filters);
  const rows = report.datasets.live_execution, slot = rows.find((row) => row.row_type === "SLOT")!;
  assert.equal(slot.entry_state, "CLOSED"); assert.equal(slot.operation_sequence, 7);
  assert.equal(slot.prospective_entry_price, 90); assert.equal(slot.allocation_role, "GOAL_HELD_PARKED");
  assert.equal(slot.prospective_price_basis, "CURRENT_SLOT_REFERENCE_NOT_AN_EXCHANGE_FILL");
  assert.deepEqual(slot.prospective_level_source, sources.robot_v1_live_runs[0]!.config_snapshot.entry_price_sources.held);
  assert.equal(rows.find((row) => row.row_type === "ORDER")?.price, 100);
  assert.equal(rows.find((row) => row.row_type === "FILL")?.price, 100);
  assert.deepEqual(rows.find((row) => row.row_type === "EVENT")?.details, sources.robot_v1_live_events[0]!.details);
  assert.equal(report.datasets.checks.find((row) => row.code === "UNCOMMITTED_LEVEL_POOL_PROVENANCE")?.status, "PASS");
  const pack = buildReportPackage(report, filters, at);
  assert.equal(pack.manifest.report_version, 35);
  assert.match(pack.files.find((file) => file.name === "LIVE_EXECUTION.csv")!.content, /prospective_entry_price.*prospective_reference_price/);
  const json = JSON.parse(pack.files.find((file) => file.name === "AUDITORIA_COMPLETA.json")!.content);
  assert.equal(json.datasets.live_execution.find((row: Record<string, unknown>) => row.row_type === "RUN").entry_level_pool_policy, policy);
  assert.deepEqual(sources, before);
});

test("missing adoption is legacy neutral; missing committed proof warns and invented levels fail", () => {
  const run = fixture().robot_v1_live_runs[0]!;
  const audit = (value: unknown, incomplete: string[] = []) => auditLevelPoolCheckpoints([{ ...run, row_type: "RUN", config_snapshot: value }], incomplete);
  assert.deepEqual(audit({ entry_priority_policy: "MONTHLY_GAINS_V1" }), []);
  assert.equal(audit({ entry_level_pool_policy: policy })[0]?.status, "WARNING");
  const config = structuredClone(run.config_snapshot);
  assert.equal(audit(config, ["robot_v1_live_runs:partial"])[0]?.status, "WARNING");
  config.entry_priority_checkpoint.assignments[0]!.price = 99;
  assert.equal(audit(config)[0]?.status, "FAIL");
  config.entry_priority_checkpoint.assignments[0]!.price = 100;
  config.entry_priority_checkpoint.assignments[1]!.sourceId = "held";
  assert.equal(audit(config)[0]?.status, "FAIL");
});

test("allocation sanitizer keeps nullable held rank, provenance and boolean while removing unrecognized data", () => {
  const checkpoint = fixture().robot_v1_live_events[0]!.details;
  const result = levelPoolAllocationAudit({ ...checkpoint, secret: "private", assignments: checkpoint.assignments.map((row) => ({ ...row, private: "hidden" })) })!;
  assert.equal(result.level_pool_policy, policy);
  assert.equal((result.assignments as Record<string, unknown>[])[1]!.rank, null);
  assert.equal((result.assignments as Record<string, unknown>[])[1]!.goalHeld, true);
  assert.ok(!JSON.stringify(result).includes("private") && !JSON.stringify(result).includes("hidden"));
});
