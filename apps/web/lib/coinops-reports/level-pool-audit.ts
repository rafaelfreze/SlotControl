import type { AuditRow } from "./trigger-audit.ts";

const POLICY = "UNCOMMITTED_LEVEL_POOL_V1";
const object = (value: unknown): AuditRow => value && typeof value === "object" && !Array.isArray(value) ? value as AuditRow : {};
const positive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0;
const text = (value: unknown) => typeof value === "string" && value.length <= 200 && !/[\r\n]/.test(value)
  && !/bearer\s|(?:secret|password|api[_ -]?key|authorization)\s*[:=]|eyJ[A-Za-z0-9_-]+\./i.test(value);

/** Only persisted allocation metadata; these prices are never exchange fills. */
export function levelPoolAllocationAudit(value: unknown): AuditRow | null {
  const row = object(value);
  if (row.policy !== "MONTHLY_GAINS_V1") return null;
  const out: AuditRow = {};
  for (const key of ["policy", "level_pool_policy", "plan_id", "period", "committed_at", "old_client_order_id", "desired_slot_id", "symbol", "quote_asset"])
    if (text(row[key])) out[key] = row[key];
  if (Array.isArray(row.assignments) && row.assignments.length <= 100) out.assignments = row.assignments.map((value) => {
    const assignment = object(value), result: AuditRow = {};
    for (const key of ["id", "sourceId", "sourceOrigin"]) if (text(assignment[key])) result[key] = assignment[key];
    for (const key of ["slotNumber", "previousPrice", "price", "rank"])
      if (assignment[key] === null || typeof assignment[key] === "number" && Number.isFinite(assignment[key])) result[key] = assignment[key];
    if (typeof assignment.goalHeld === "boolean") result.goalHeld = assignment.goalHeld;
    return result;
  });
  return out;
}

/** Checkpoint checks do not certify a current goal, balance, TP or Binance state. */
export function auditLevelPoolCheckpoints(rows: AuditRow[], incompleteSources: string[] = []): AuditRow[] {
  return rows.filter((row) => row.row_type === "RUN").map((run) => {
    const config = object(run.config_snapshot), checkpoint = object(config.entry_priority_checkpoint);
    const policy = config.entry_level_pool_policy ?? checkpoint.level_pool_policy;
    const scope = { code: "UNCOMMITTED_LEVEL_POOL_PROVENANCE", environment: "REAL", asset: run.asset,
      run_id: run.id, trading_engine_id: run.trading_engine_id, exchange_account_id: run.exchange_account_id,
      plan_id: checkpoint.plan_id ?? null, evidence_scope: "PERSISTED_ALLOCATION_METADATA_NOT_CURRENT_FINANCIAL_STATE" };
    if (policy === undefined) return null;
    if (policy !== POLICY || checkpoint.level_pool_policy !== POLICY)
      return { ...scope, status: "WARNING", explanation: "Política do pool sem checkpoint correspondente; proveniência não comprovada." };
    const assignments = Array.isArray(checkpoint.assignments) ? checkpoint.assignments.map(object) : [];
    if (!assignments.length || typeof checkpoint.plan_id !== "string" || !/^[a-f0-9]{64}$/.test(checkpoint.plan_id)
      || typeof checkpoint.committed_at !== "string" || !Number.isFinite(Date.parse(checkpoint.committed_at))
      || incompleteSources.some((source) => source.startsWith("robot_v1_live_runs")))
      return { ...scope, status: "WARNING", explanation: "Checkpoint comprometido ou fonte de run incompleto; ausência não comprova permutação." };
    const ids = new Set(assignments.map((assignment) => assignment.id));
    const sourceIds = new Set(assignments.map((assignment) => assignment.sourceId));
    const valid = checkpoint.policy === "MONTHLY_GAINS_V1" && assignments.length <= 100
      && ids.size === assignments.length && sourceIds.size === assignments.length
      && assignments.every((assignment) => text(assignment.id) && text(assignment.sourceId)
        && Number.isInteger(assignment.slotNumber) && Number(assignment.slotNumber) >= 1 && Number(assignment.slotNumber) <= 100
        && positive(assignment.previousPrice) && positive(assignment.price)
        && (assignment.rank === null || Number.isInteger(assignment.rank) && Number(assignment.rank) >= 1 && Number(assignment.rank) <= 100)
        && ["GRID", "REENTRY"].includes(String(assignment.sourceOrigin))
        && (assignment.goalHeld === undefined || typeof assignment.goalHeld === "boolean")
        && assignments.find((source) => source.id === assignment.sourceId)?.previousPrice === assignment.price);
    return { ...scope, status: valid ? "PASS" : "FAIL", explanation: valid
      ? "Checkpoint comprova permutação dos mesmos níveis prospectivos com origem por slot; goalHeld identifica proprietário guardado. Não comprova estado financeiro atual, fill, capital ou proteção."
      : "Atribuições não formam permutação íntegra com identidade, preço anterior e origem comprovados; não inferir execução." };
  }).filter((row): row is NonNullable<typeof row> => row !== null);
}

export function prospectiveLevelAudit(slot: AuditRow, run: AuditRow | undefined): AuditRow {
  const config = object(run?.config_snapshot), checkpoint = object(config.entry_priority_checkpoint);
  const assignment = Array.isArray(checkpoint.assignments) ? checkpoint.assignments.map(object).find((row) => row.id === slot.id) : undefined;
  const source = object(object(config.entry_price_sources)[String(slot.id)]);
  return { prospective_entry_price: slot.target_buy_price ?? null, prospective_reference_price: slot.entry_reference_price ?? null,
    prospective_price_basis: "CURRENT_SLOT_REFERENCE_NOT_AN_EXCHANGE_FILL", entry_level_pool_policy: config.entry_level_pool_policy ?? null,
    allocation_goal_held: typeof assignment?.goalHeld === "boolean" ? assignment.goalHeld : null,
    allocation_role: assignment ? assignment.goalHeld === true ? "GOAL_HELD_PARKED" : "ELIGIBLE_LEVEL_OWNER" : null,
    prospective_level_source: Object.fromEntries(Object.entries(source).filter(([key, value]) =>
      ["run_id", "engine_id", "slot_id", "source_slot_id", "price", "source_origin", "plan_id", "goal_held_level"].includes(key)
      && (text(value) || positive(value) || key === "goal_held_level" && typeof value === "boolean"))) };
}
