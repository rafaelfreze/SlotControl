import assert from "node:assert/strict";
import test from "node:test";
import { buildAuditReport } from "./report-engine.ts";

test("ATH profile recovery exports bounded observation and unchanged-profile financial safeguards", () => {
  const report = buildAuditReport({ sources: {}, incompleteSources: [], warnings: [],
    generatedAt: "2026-11-02T18:00:00Z", scope: { tenantId: "fixture", userId: "fixture" } },
    { start: "2026-11-02T00:00:00Z", end: "2026-11-03T00:00:00Z", assets: ["SOL"], environments: ["REAL"] });
  const rule = report.datasets.rules.find(row => row.parameter === "ath_profile_read_recovery");
  assert.equal(rule?.version, 1);
  assert.equal(rule?.value, "BOUNDED_GET_UNCHANGED_PROFILE_TWICE_BEFORE_ENGINE_RESUME");
  assert.match(String(rule?.notes), /não comprova timeout\/503/);
  assert.match(String(rule?.notes), /idêntico duas vezes/);
  assert.match(String(rule?.notes), /BLOCKED_SAFE no engine/);
});
import { REPORT_VERSION } from "./filters.ts";

test("v22 publishes the observation and recurrence contract without claiming missing evidence is zero", () => {
  assert.equal(REPORT_VERSION, 35);
  const report = buildAuditReport({ sources: {}, incompleteSources: [], warnings: [],
    generatedAt: "2026-10-05T12:00:00Z", scope: { tenantId: "fixture", userId: "fixture" } },
  { start: "2026-10-05T00:00:00Z", end: "2026-10-06T00:00:00Z", assets: ["BTC", "SOL"], environments: ["REAL"] });
  const rule = report.datasets.rules.find(row => row.parameter === "normal_trading_observation_retry");
  assert.equal(rule?.value, "READ_ONLY_BOUNDED_RETRY_WITH_PERSISTENT_CHECKPOINT");
  assert.equal(rule?.evidence_scope, "CURRENT_CODE_CONTRACT");
  const permission = report.datasets.rules.find(row => row.parameter === "production_permission_observation");
  assert.equal(permission?.value, "TYPED_GET_OUTAGE_NO_PERMISSION_OR_WRITE_RETRY");
  assert.equal(permission?.version, 2);
  assert.match(String(permission?.notes), /create\/cancel não recebem retry/);
  assert.match(String(permission?.notes), /A causa upstream histórica permanece desconhecida/);
  assert.match(String(permission?.notes), /ASSERT_PROTECTION.*BUY já residente/);
  assert.match(String(permission?.notes), /CREATE_TP com ACK/);
  assert.match(String(permission?.notes), /PROVEN_NEVER_SUBMITTED/);
  assert.match(String(rule?.notes), /UNKNOWN, não 0%/);
  assert.match(String(rule?.notes), /RECURRENCE_REGRESSION/);
  assert.equal(rule?.version, 5);
  assert.match(String(rule?.notes), /Status 0 no envelope exato do SDK, sem código do provedor, permite repetir somente o GET/);
  assert.match(String(rule?.notes), /registry: somente timeout comprovado/);
  assert.match(String(rule?.notes), /sem reutilizar autorização parcial/);
  assert.match(String(rule?.notes), /LEDGER_READ_STALE local/);
  assert.match(String(rule?.notes), /25 slots físicos únicos/);
  assert.match(String(rule?.notes), /CAS do mesmo incidente/);
  assert.match(String(rule?.notes), /ledger\/monthly_gains/);
  assert.match(String(rule?.notes), /nunca zeram gains por falha/);
  assert.match(String(rule?.notes), /Target ausente, ganho divergente ou ambíguo permanece fechado/);
  const config = report.datasets.rules.find(row => row.parameter === "strategy_config_observation_retry");
  assert.equal(config?.value, "SHARED_LEDGER_GET_POLICY_NO_MUTATION_RETRY");
  assert.equal(config?.version, 1);
  assert.match(String(config?.notes), /zero PENDING\/APPLYING\/BLOCKED_SAFE/);
  assert.match(String(config?.notes), /strategy_config_pending=false por CAS/);
  assert.match(String(config?.notes), /Nenhum POST\/RPC\/mutação recebe retry/);
});

test("v22 exports persisted ledger read diagnostics without inventing provider error or recovery", () => {
  const details = { stage: "RECONCILE_ORDERS", source: "ENGINE", root_code: "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE",
    read_path: "ledger/orders", read_attempts: 2, http_status: 504, provider_code: "PGRST003" };
  const report = buildAuditReport({ sources: { robot_v1_live_alerts: [{ id: "alert", asset: "SOL",
    trading_engine_id: "engine-a", exchange_account_id: "account-a", code: "COINOPS_LIVE_TRANSIENT_LEDGER_READ",
    details, first_seen_at: "2026-10-07T15:25:09Z", last_seen_at: "2026-10-07T15:25:09Z", resolved_at: null }] },
    incompleteSources: [], warnings: [], generatedAt: "2026-10-07T15:26:00Z",
    scope: { tenantId: "fixture", userId: "fixture" } },
    { start: "2026-10-07T00:00:00Z", end: "2026-10-08T00:00:00Z", assets: ["BTC", "SOL"], environments: ["REAL"] });
  const row = report.datasets.live_execution.find(row => row.row_type === "ALERT");
  assert.deepEqual(row?.details, details);
  assert.equal(row?.resolved_at, null); assert.equal(row?.trading_engine_id, "engine-a");
});

test("v22 exports typed restriction read evidence without claiming permission or financial recovery", () => {
  const details = { stage: "READ_STATE", source: "ENGINE", root_code: "EXECUTOR_PRODUCTION_PERMISSION_READ_UNAVAILABLE",
    read_path: "/v1/state", read_attempts: 4, http_status: 503,
    provider_read_path: "/sapi/v1/account/apiRestrictions", provider_http_status: 503, provider_code: -1000 };
  const report = buildAuditReport({ sources: { robot_v1_live_alerts: [{ id: "alert", asset: "SOL",
    trading_engine_id: "engine-b", exchange_account_id: "account-a", code: "COINOPS_LIVE_TRANSIENT_EXECUTOR_READ",
    details, first_seen_at: "2026-10-11T12:00:00Z", last_seen_at: "2026-10-11T12:00:00Z", resolved_at: null }] },
    incompleteSources: [], warnings: [], generatedAt: "2026-10-11T12:01:00Z",
    scope: { tenantId: "fixture", userId: "fixture" } },
    { start: "2026-10-11T00:00:00Z", end: "2026-10-12T00:00:00Z", assets: ["BTC", "SOL"], environments: ["REAL"] });
  const row = report.datasets.live_execution.find(row => row.row_type === "ALERT");
  assert.deepEqual(row?.details, details);
  assert.equal(row?.resolved_at, null);
  assert.equal(row?.trading_engine_id, "engine-b");
  assert.equal(row?.exchange_account_id, "account-a");
});

import { buildReportPackage } from "./report-package.ts";

test("protected idle permission recovery exports its guarded rule and persisted proof in JSON/CSV", () => {
  const details = { source: "VERIFIED_READ_RECOVERY", recovery_proof: "PERMISSION_PROTECTED_IDLE_SETTLED_TWICE" };
  const source = { sources: { robot_v1_live_runs: [{ id: "run", asset: "SOL", symbol: "SOLBRL", status: "ACTIVE",
      created_at: "2026-12-01T12:00:00Z", trading_engine_id: "engine", exchange_account_id: "account" }],
    robot_v1_live_events: [{ id: "recovery", run_id: "run", event_type: "LIVE_RESUMED",
      observed_at: "2026-12-18T12:00:00Z", details, trading_engine_id: "engine", exchange_account_id: "account" }] },
    incompleteSources: [], warnings: [], generatedAt: "2026-12-18T12:01:00Z", scope: { tenantId: "fixture", userId: "fixture" } };
  const before = structuredClone(source);
  const report = buildAuditReport(source, { start: "2026-12-18T00:00:00Z", end: "2026-12-19T00:00:00Z",
    assets: ["SOL"], environments: ["REAL"] });
  const rule = report.datasets.rules.find(row => row.parameter === "production_permission_observation");
  assert.equal(rule?.version, 2);
  assert.match(String(rule?.notes), /grade física completa.*OPEN.*PLANNED vazios/);
  assert.match(String(rule?.notes), /Admissão de capacidade permanece independente/);
  assert.deepEqual(report.datasets.live_execution.find(row => row.id === "recovery")?.details, details);
  const pack = buildReportPackage(report, { start: "2026-12-18T00:00:00Z", end: "2026-12-19T00:00:00Z", assets: ["SOL"], environments: ["REAL"] }, source.generatedAt, "fixture-sha");
  for (const name of ["AUDITORIA_COMPLETA.json", "LIVE_EXECUTION.csv"])
    assert.match(pack.files.find(file => file.name === name)!.content, /PERMISSION_PROTECTED_IDLE_SETTLED_TWICE/);
  assert.equal(pack.manifest.financial_writes_from_export, 0);
  assert.deepEqual(source, before);
});
