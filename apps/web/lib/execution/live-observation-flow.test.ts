import * as capturedMonthly from "./monthly-read-recovery.ts";
import * as closedCycleMetadata from "./closed-cycle-metadata-recovery.ts";
import * as ledgerDictionaryScope from "./live-ledger-dictionary-scope.ts";
import test from "node:test";
import * as slotTopology from "./engine-slot-topology.ts";
import * as observationRetryBudget from "./live-observation-retry-budget.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as readErrors from "./live-read-error.ts";
import { readLiveExposure } from "./live-exposure-read.ts";
import { resolveAccountBudgetAlert, AccountBudgetAlertResolutionError } from "./live-account-budget-alert.ts";
import { liveEngineOrderPrefix, LIVE_ACTIVE_ORDER_STATUSES, LIVE_TERMINAL_ORDER_STATUSES } from "./robot-v1-live-cycle.ts";
import * as liveAudit from "./live-audit-event.ts";
import * as resetMilestone from "./live-reset-recovery.ts";
import * as marketEntryPolicy from "./market-entry-policy.ts";

/** Execute the real advanceOnce catch/checkpoint/release logic. Financial work
 * and network are replaced with fixtures; an unexpected dependency cannot trade. */
function fixture(error:Error, oldFirstSeen?:string, engineId="engine-a", registryFailure=false,
  metadata?: { next?: string; writeFailure?: "transient" | "permission"; absent?: boolean; athFailure?: boolean; armFailure?: boolean;
    sell?: boolean; pendingAck?: boolean; prioritySqlGuard?: boolean; protectionFailure?: boolean;
    auditFailure?: "once" | "committed" | "persistent" | "hard";
    reset?: { existing?: boolean; currentOpen?: number; changed?: Record<string, unknown>;
      readFailure?: "once" | "persistent" | "hard"; loseLease?: boolean } }) {
  const writes:Array<{table:string,data:Record<string,unknown>,filters:Record<string,unknown>}>=[];
  const effects = { arm: 0, reconcileOrder: 0, protect: 0, snapshot: 0, auditWrites: 0 };
  let auditRow: Record<string, unknown> | null = null;
  const previousRunId = "64b267d0-3897-4783-a07e-69c427472f81";
  const run={id:`run-${engineId}`,trading_engine_id:engineId,exchange_account_id:"same-account",operator_id:"operator",
    tenant_id:"tenant",product_id:"product",user_id:"user",asset:"SOL",symbol:"SOLBRL",quote_asset:"BRL",strategy_version:"fixture",lease_owner:"lease",
    previous_run_id: metadata?.reset ? previousRunId : null, created_at: new Date(Date.now() - 86_400_000).toISOString(), config_snapshot: { slot_goal_adopted: true },
    engine: { trading_engine_id: engineId, exchange_account_id: "same-account", base_asset: "SOL", status: "ACTIVE",
      legacy_compatible: false, executor_shard_id: "executor-03" } };
  const scope = Object.fromEntries(["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id",
    "trading_engine_id", "quote_asset"].map(key => [key, run[key as keyof typeof run]]));
  let resetMilestoneRow: Record<string, unknown> | null = metadata?.reset?.existing ? { ...scope, run_id: run.id,
    event_key: `RESET_RECOVERED:${previousRunId}`, event_type: "RESET_RECOVERED", slot_number: null,
    observed_at: new Date(Date.now() - 3_600_000).toISOString(),
    details: { previous_run_id: previousRunId, open_positions: 1, resident_buy_count: 1 },
    ...metadata.reset.changed } : null;
  let resetReads = 0;
  const order = { ...run, id: "resident-buy", run_id: run.id, slot_id: "slot-8", operation_sequence: 1,
    side: metadata?.sell ? "SELL" : "BUY", status: "NEW", executed_quantity: 0, trades_reconciled: true,
    client_order_id: `${liveEngineOrderPrefix(run.engine)}8-${metadata?.sell ? "S" : "B"}-fixture`, strategy_decision_id: "decision-8",
    exchange_order_id: "binance-next-buy-8" };
  const budgetAlert = { ...run, id: "budget-warning", alert_key: `LIVE_RUN:${run.id}:ACCOUNT_ORDER_BUDGET`,
    code: "COINOPS_ACCOUNT_ORDER_BUDGET_UNKNOWN", first_seen_at: "2026-10-14T00:00:00Z",
    last_seen_at: "2026-10-14T00:01:00Z", resolved_at: null,
    details: { run_id: run.id, side: order.side, client_order_id: order.client_order_id } };
  const service={from(table:string){
    const filters:Record<string,unknown>={};let data:Record<string,unknown>|null=null;
    const result=()=>{
      if(data)writes.push({table,data,filters:{...filters}});
      if (table === "robot_v1_live_events" && metadata?.reset) {
        if (!data && filters.event_key === `RESET_RECOVERED:${previousRunId}`) {
          resetReads++;
          if (metadata.reset.readFailure === "hard" || metadata.reset.readFailure === "persistent"
            || metadata.reset.readFailure === "once" && resetReads === 1)
            return { data: null, error: { code: metadata.reset.readFailure === "hard" ? "42501" : "PGRST003" },
              status: metadata.reset.readFailure === "hard" ? 403 : 503 };
          return { data: resetMilestoneRow ? [resetMilestoneRow] : [], error: null, status: 200 };
        }
        if (data?.event_type === "RESET_RECOVERED") {
          resetMilestoneRow ??= { ...structuredClone(data), observed_at: new Date().toISOString() };
          return { data: null, error: null, status: 201 };
        }
      }
      if (table === "robot_v1_live_events" && metadata?.auditFailure) {
        if (data) {
          effects.auditWrites++; auditRow = structuredClone(data);
          if (metadata.auditFailure !== "once" || effects.auditWrites === 1)
            return { data: null, error: { code: metadata.auditFailure === "hard" ? "42501" : "PGRST003",
              message: "PRIVATE_AUDIT_PROVIDER_PAYLOAD" }, status: metadata.auditFailure === "hard" ? 403 : 503 };
          return { data: null, error: null, status: 200 };
        }
        return { data: metadata.auditFailure === "committed" && auditRow ? [auditRow] : [], error: null, status: 200 };
      }
      if (metadata && table === "robot_v1_live_alerts" && filters.alert_key === budgetAlert.alert_key) {
        if (!data) return { data: metadata.absent ? [] : [budgetAlert], error: null };
        if (metadata.writeFailure) return { data: null, error: { code: metadata.writeFailure === "permission"
          ? "42501" : "PGRST001", message: "Private provider payload must not escape" },
          status: metadata.writeFailure === "permission" ? 403 : 503 };
        Object.assign(budgetAlert, data);
        return { data: [{ id: budgetAlert.id }], error: null };
      }
      if (metadata && table === "robot_v1_strategy_decisions") return { data: [{ ...run,
        decision_id: order.strategy_decision_id, environment: "REAL", cycle_id: run.id,
        slot_id: order.slot_id, operation_sequence: 1, action_type: metadata.sell ? "CREATE_TP" : "ARM_NEXT_BUY", result: metadata.pendingAck ? "PENDING" : "COMPLETED",
        completed_at: "2026-10-14T00:02:00Z", exchange_ack_at: "2026-10-14T00:02:00Z",
        observed_next_state: { exchange_order_id: order.exchange_order_id } }], error: null };
      if (metadata && table === "account_order_budget_reservations") return { data: [{ ...run,
        executor_shard_id: "executor-03", client_order_id: order.client_order_id,
        reserved_at: "2026-10-14T00:01:00Z", acknowledged_at: metadata.pendingAck ? null : "2026-10-14T00:02:00Z" }], error: null };
      if (metadata && table === "robot_v1_live_runs" && data?.lease_until)
        return { data: metadata.reset?.loseLease && resetReads > 0 ? null : { id: run.id }, error: null };
      return {error:null,data:oldFirstSeen?{first_seen_at:oldFirstSeen}:null};
    };
    const chain={select:()=>chain,update:(v:Record<string,unknown>)=>{data=v;return chain;},upsert:(v:Record<string,unknown>)=>{data=v;return chain;},
      eq:(k:string,v:unknown)=>{filters[k]=v;return chain;},is:(k:string,v:unknown)=>{filters[k]=v;return chain;},
      limit:()=>chain, abortSignal:()=>chain, gt:()=>chain,
      maybeSingle:async()=>result(),then:(done:(v:unknown)=>unknown)=>Promise.resolve(result()).then(done)};
    return chain;
  }};
  const deps:Record<string,unknown>={
    "./monthly-read-recovery": capturedMonthly,
    "./closed-cycle-metadata-recovery": closedCycleMetadata,
    "./live-ledger-dictionary-scope": ledgerDictionaryScope,
    "./robot-v1-live-cycle": { LIVE_ACTIVE_ORDER_STATUSES, LIVE_TERMINAL_ORDER_STATUSES },
    "./live-audit-event": liveAudit,
    "./live-reset-recovery": resetMilestone,
    "./market-entry-policy": marketEntryPolicy,
    "./live-observation-retry-budget": observationRetryBudget,
    "./engine-slot-topology": slotTopology,
    "./live-read-error":readErrors,
    "./live-account-budget-alert": { resolveAccountBudgetAlert, AccountBudgetAlertResolutionError },
    "./live-exposure-read":{readLiveExposure},
    "../supabase/service-role":{createServiceRoleClient:()=>service},
    "./strategy-engine":{STRATEGY_VERSION:"fixture"},
    "./live-executor-transport":{readLiveExecutorState:async()=>{
      effects.snapshot++;
      if (!metadata) throw error;
      return { open_orders: [], filters: { quantityStep: .001 } };
    }},
    "./account-order-budget-server":{AccountOrderBudgetHold:class extends Error{}},
  };
  const compiled=ts.transpileModule(readFileSync(new URL("./robot-v1-live-server.ts",import.meta.url),"utf8"),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports:Record<string,unknown>={};
  new Function("require","exports","fixtureRun","registryError","metadata","fixtureOrder","effects","fixtureBudgetAlert",compiled+`
    assertScope=()=>{}; claim=async()=>fixtureRun; validateRunEngine=async()=>{if(registryError&&!metadata?.athFailure&&!metadata?.armFailure)throw registryError;};
    runRows=async()=>({slots:metadata?.reset?Array.from({length:metadata.reset.currentOpen??5},()=>({position_quantity:1})):[],orders:metadata?[fixtureOrder]:[],accounts:[]}); assertLiveResidentPrices=()=>{};
    if (metadata) {
      reconcileOrder=async()=>{effects.reconcileOrder++;};
      ensureTakeProfits=async()=>{effects.protect++;};
      recycleClosedSlots=async()=>{}; assertAllPositionsProtected=async()=>{if(metadata.protectionFailure)throw Error("COINOPS_LIVE_TP_UNPROTECTED");};
      applyPendingStrategyUpdate=async()=>{}; configUpdatePending=async()=>false;
      hydrateRetainedGridContexts=async()=>{};
      restartClosedCycle=async()=>null; applyAthTransition=async()=>{if(metadata.athFailure)throw registryError;};
      armNextEntry=async()=>{effects.arm++;if(metadata.armFailure)throw registryError;if(metadata.prioritySqlGuard&&fixtureBudgetAlert.resolved_at===null)
        throw Error("COINOPS_LIVE_ENTRY_PRIORITY_COMMIT_UNPROVEN");return metadata.next??"HIGHEST_PRIORITY_BUY_ALREADY_RESIDENT";};
      confirmCapitalRefreshes=async()=>{};
    }
    exports.testAdvance=()=>advanceLiveRunOnce(fixtureRun.id,"LIVE_CRON");
  `)((name:string)=>deps[name]??{},exports,run,registryFailure||metadata?.athFailure||metadata?.armFailure?error:null,metadata,order,effects,budgetAlert);
  return {execute:exports.testAdvance as ()=>Promise<{status:string}>,writes,run,effects};
}

test("a priority stale hold completes protected reconciliation without closing entry gates", async () => {
  const f = fixture(new Error("unused"), undefined, "engine-a", false, { next: "PRIORITY_WATCHDOG_STALE_HOLD" });
  assert.deepEqual(await f.execute(), { status: "OK", next: "PRIORITY_WATCHDOG_STALE_HOLD" });
  assert.equal(f.effects.snapshot, 4, "a settled pass with no gain to credit needs no credit-specific exchange snapshot");
  assert.equal(f.effects.protect, 1);
  assert.equal(f.effects.arm, 1);
  const event = f.writes.find(write => write.data.event_type === "RECONCILED");
  assert.equal((event?.data.details as Record<string, unknown>)?.next, "PRIORITY_WATCHDOG_STALE_HOLD");
  assert.ok(f.writes.some(write => write.table === "robot_v1_live_runs"
    && write.filters.id === f.run.id && typeof write.data.last_reconciled_at === "string"));
  assert.ok(f.writes.every(write => !write.data.kill_switch));
});

test("rate-limited safety GET during ARM_ENTRY checkpoints and preserves protection; prolonged outage stays engine-local", async () => {
  const error = new readErrors.LiveReadUnavailable("EXECUTOR_BINANCE_RATE_LIMITED", "/v1/state", 1, 503);
  for (const id of ["engine-a", "engine-b"]) {
    const f = fixture(error, undefined, id, false, { armFailure: true });
    assert.equal((await f.execute()).status, "RETRY");
    assert.equal(f.effects.protect, 1); assert.equal(f.effects.arm, 1);
    assert.equal(f.writes.some(w => w.data.kill_switch), false);
    const warning = f.writes.find(w => w.data.severity === "WARNING")!;
    assert.equal((warning.data.details as Record<string, unknown>).stage, "ARM_ENTRY");
    assert.equal((warning.data.details as Record<string, unknown>).read_path, "/v1/state");
    const stale = fixture(error, new Date(Date.now() - 360_000).toISOString(), id, false, { armFailure: true });
    await assert.rejects(stale.execute(), /COINOPS_LIVE_EXECUTOR_READ_STALE/);
    assert.ok(stale.writes.filter(w => w.data.kill_switch).every(w => w.filters.id === id || w.filters.trading_engine_id === id));
    assert.equal(stale.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots"].includes(w.table)), false);
  }
});

test("ATH ticker outage checkpoints after TP protection, then contains only the affected engine after five minutes", async () => {
  for (const engineId of ["engine-a", "engine-b"]) {
    const error = new readErrors.LiveReadUnavailable("COINOPS_LIVE_ATH_PRICE_TIMEOUT", "market/ath_ticker/SOLUSDC", 2);
    const recent = fixture(error, undefined, engineId, false, { athFailure: true });
    assert.equal((await recent.execute()).status, "RETRY");
    assert.equal(recent.effects.protect, 1); assert.equal(recent.effects.arm, 0);
    assert.equal(recent.writes.some(w => w.data.kill_switch), false);
    const warning = recent.writes.find(w => w.data.severity === "WARNING")!;
    assert.equal((warning.data.details as Record<string, unknown>).stage, "ATH_TRANSITION");
    assert.equal(warning.data.trading_engine_id, engineId);
    const expired = fixture(error, new Date(Date.now() - 360_000).toISOString(), engineId, false, { athFailure: true });
    await assert.rejects(expired.execute(), /COINOPS_LIVE_EXECUTOR_READ_STALE/);
    assert.equal(expired.effects.protect, 1); assert.equal(expired.effects.arm, 0);
    const gates = expired.writes.filter(w => w.data.kill_switch === true);
    assert.equal(gates.length, 2);
    assert.ok(gates.every(w => w.filters.id === engineId || w.filters.trading_engine_id === engineId));
    assert.equal(expired.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots"].includes(w.table)), false);
  }
});

test("exhausted observation resumes through normal cron checkpoint, never Watchdog or a financial gate",async()=>{
  for(const id of ["engine-a","engine-b"]){
    const f=fixture(new readErrors.LiveReadUnavailable("EXECUTOR_ORDER_QUERY_FAILED","/v1/query-order",4,503),undefined,id);
    assert.equal((await f.execute()).status,"RETRY");
    assert.ok(f.writes.every(w=>!w.data.kill_switch));
    const warning=f.writes.find(w=>w.table==="robot_v1_live_alerts")!;
    assert.equal(warning.data.trading_engine_id,id);
    assert.deepEqual(warning.data.details,{run_id:f.run.id,stage:"RECONCILE_ORDERS",source:"ENGINE",root_code:"EXECUTOR_ORDER_QUERY_FAILED",read_path:"/v1/query-order",read_attempts:4,http_status:503});
    const release=f.writes.find(w=>w.table==="robot_v1_live_runs")!;
    assert.equal(release.data.last_error,null);assert.equal(release.data.last_reconciled_at,undefined);
    assert.equal(release.filters.id,f.run.id);assert.equal(release.filters.lease_owner,"lease");
  }
});

test("typed restriction read outage checkpoints the normal engine flow; prolonged outage blocks only that engine", async () => {
  const error = new readErrors.LiveReadUnavailable("EXECUTOR_PRODUCTION_PERMISSION_READ_UNAVAILABLE", "/v1/state", 4, 503);
  for (const engineId of ["engine-a", "engine-b"]) {
    const transient = fixture(error, undefined, engineId);
    assert.equal((await transient.execute()).status, "RETRY");
    assert.ok(transient.writes.every(write => !write.data.kill_switch));
    const alert = transient.writes.find(write => write.table === "robot_v1_live_alerts")!;
    assert.equal(alert.data.trading_engine_id, engineId);
    assert.equal(alert.data.code, "COINOPS_LIVE_TRANSIENT_EXECUTOR_READ");
    assert.equal((alert.data.details as Record<string, unknown>).root_code, error.code);
    assert.equal((alert.data.details as Record<string, unknown>).read_attempts, 4);
    const release = transient.writes.find(write => write.table === "robot_v1_live_runs")!;
    assert.equal(release.filters.id, transient.run.id);
    assert.equal(release.data.last_error, null);
    assert.equal(release.data.last_reconciled_at, undefined);
  }
  const stale = fixture(error, new Date(Date.now() - 301000).toISOString(), "engine-b");
  await assert.rejects(stale.execute(), /COINOPS_LIVE_EXECUTOR_READ_STALE/);
  assert.ok(stale.writes.filter(write => write.table === "trading_engines")
    .every(write => write.filters.id === "engine-b" && write.data.kill_switch === true));
  const denied = fixture(new readErrors.ExecutorHttpError("EXECUTOR_PRODUCTION_PERMISSION_DENIED", 503));
  await assert.rejects(denied.execute(), /COINOPS_LIVE_RECONCILE_ORDERS_FAILED/);
  assert.ok(denied.writes.some(write => write.table === "trading_engines" && write.data.kill_switch === true));
});

test("registry timeout before any exchange access checkpoints RETRY and does not claim freshness", async () => {
  for (const engineId of ["engine-a", "engine-b"]) {
    const f = fixture(new readErrors.LiveReadUnavailable("COINOPS_OPERATOR_REGISTRY_READ_TIMEOUT",
      "registry/trading_engines", 2), undefined, engineId, true);
    assert.equal((await f.execute()).status, "RETRY");
    assert.ok(f.writes.every(w => !w.data.kill_switch));
    const alert = f.writes.find(w => w.table === "robot_v1_live_alerts")!;
    assert.equal(alert.data.trading_engine_id, engineId);
    assert.equal((alert.data.details as Record<string, unknown>).stage, "LOAD_LEDGER");
    assert.equal((alert.data.details as Record<string, unknown>).read_attempts, 2);
    assert.equal(f.writes.find(w => w.table === "robot_v1_live_runs")!.data.last_reconciled_at, undefined);
  }
});

test("persistent registry outage blocks only the affected engine; permission errors never become RETRY", async () => {
  const f = fixture(new readErrors.LiveReadUnavailable("COINOPS_OPERATOR_REGISTRY_READ_TIMEOUT",
    "registry/trading_engines", 2), new Date(Date.now() - 301000).toISOString(), "engine-b", true);
  await assert.rejects(f.execute(), /COINOPS_LIVE_EXECUTOR_READ_STALE/);
  assert.ok(f.writes.some(w => w.table === "trading_engines" && w.filters.id === "engine-b" && w.data.kill_switch));
  const denied = fixture(new Error("COINOPS_OPERATOR_SCOPE_DENIED"), undefined, "engine-a", true);
  await assert.rejects(denied.execute(), /COINOPS_OPERATOR_SCOPE_DENIED/);
  assert.ok(denied.writes.some(w => w.table === "trading_engines" && w.filters.id === "engine-a" && w.data.kill_switch));
});
test("persistent observation outage remains engine-local fail-closed and keeps root evidence",async()=>{
  const f=fixture(new readErrors.LiveReadUnavailable("EXECUTOR_ORDER_QUERY_FAILED","/v1/query-order",4,503),new Date(Date.now()-301000).toISOString());
  await assert.rejects(f.execute(),/COINOPS_LIVE_EXECUTOR_READ_STALE/);
  assert.ok(f.writes.some(w=>w.table==="trading_engines"&&w.filters.id==="engine-a"&&w.data.kill_switch===true));
  assert.equal(f.writes.find(w=>w.table==="robot_v1_live_runs")!.data.last_reconciled_at,undefined);
});
test("ambiguous write-like error is not converted to an observation retry by its message",async()=>{
  const f=fixture(new Error("EXECUTOR_BINANCE_RESULT_UNKNOWN"));
  await assert.rejects(f.execute(),/COINOPS_LIVE_RECONCILE_ORDERS_FAILED/);
  assert.ok(f.writes.some(w=>w.data.kill_switch===true));
});
test("snapshot fill race stays retryable without claiming completed reconciliation",async()=>{
  const f=fixture(new Error("COINOPS_LIVE_FILLED_DURING_SNAPSHOT"));
  assert.equal((await f.execute()).status,"RETRY");
  assert.equal(f.writes.length,1); assert.equal(f.writes[0].data.last_reconciled_at,undefined);
});

test("ledger outage uses its own diagnostic code, durable retry and engine-local prolonged block", async () => {
  const error = new readErrors.LiveReadUnavailable("COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", "ledger/orders", 2, 504, "PGRST003");
  const transient = fixture(error);
  assert.equal((await transient.execute()).status, "RETRY");
  assert.ok(transient.writes.every(w => !w.data.kill_switch));
  const alert = transient.writes.find(w => w.table === "robot_v1_live_alerts")!;
  assert.equal(alert.data.code, "COINOPS_LIVE_TRANSIENT_LEDGER_READ");
  assert.equal((alert.data.details as Record<string, unknown>).provider_code, "PGRST003");
  assert.equal(transient.writes.find(w => w.table === "robot_v1_live_runs")!.data.last_reconciled_at, undefined);
  const stale = fixture(error, new Date(Date.now() - 301000).toISOString(), "engine-b");
  await assert.rejects(stale.execute(), /COINOPS_LIVE_LEDGER_READ_STALE/);
  assert.ok(stale.writes.filter(w => w.table === "trading_engines")
    .every(w => w.filters.id === "engine-b" && w.data.kill_switch === true));
});

test("typed engine binding GET exhaustion remains a scoped read checkpoint with its exact diagnostic path", async () => {
  const error = new readErrors.LiveReadUnavailable("COINOPS_EXECUTOR_BINDING_READ_UNAVAILABLE",
    "executor_binding/engine", 2, 503, "PGRST001");
  const transient = fixture(error, undefined, "engine-b");
  assert.equal((await transient.execute()).status, "RETRY");
  assert.ok(transient.writes.every(write => !write.data.kill_switch));
  const alert = transient.writes.find(write => write.table === "robot_v1_live_alerts")!;
  assert.equal(alert.data.trading_engine_id, "engine-b");
  assert.deepEqual(alert.data.details, { run_id: transient.run.id, stage: "RECONCILE_ORDERS", source: "ENGINE",
    root_code: error.code, read_path: "executor_binding/engine", read_attempts: 2, http_status: 503, provider_code: "PGRST001" });
  const stale = fixture(error, new Date(Date.now() - 301000).toISOString(), "engine-b");
  await assert.rejects(stale.execute(), /COINOPS_LIVE_EXECUTOR_READ_STALE/);
  assert.ok(stale.writes.filter(write => write.table === "trading_engines")
    .every(write => write.filters.id === "engine-b" && write.data.kill_switch === true));
});

test("normal advance performs no empty budget-alert UPDATE when the exact metadata target is absent", async () => {
  const f = fixture(new Error("unused"), undefined, "engine-b", false, { absent: true });
  assert.equal((await f.execute()).status, "OK");
  assert.equal(f.effects.arm, 1);
  assert.equal(f.effects.reconcileOrder, 1);
  assert.equal(f.writes.some(write => write.table === "robot_v1_live_alerts"
    && write.filters.alert_key === `LIVE_RUN:${f.run.id}:ACCOUNT_ORDER_BUDGET`), false);
  assert.equal(f.writes.some(write => write.data.kill_switch), false);
  assert.equal(f.writes.find(write => write.table === "robot_v1_live_runs"
    && write.data.lease_owner === null)!.data.last_error, null);
});

test("normal successor tick preserves its old reset milestone instead of replaying changing position counts", async () => {
  const f = fixture(new Error("unused"), undefined, "engine-b", false,
    { absent: true, reset: { existing: true, currentOpen: 5 } });
  assert.equal((await f.execute()).status, "OK");
  assert.equal(f.effects.arm, 1); assert.equal(f.effects.reconcileOrder, 1);
  assert.equal(f.writes.some(write => write.table === "robot_v1_live_events" && write.data.event_type === "RESET_RECOVERED"), false);
  assert.equal(f.writes.some(write => write.table === "robot_v1_live_alerts" && write.filters.code === "COINOPS_LIVE_RESET_FAILED"), false);
  assert.equal(f.writes.some(write => write.data.kill_switch), false);
});

test("a missing reset milestone is recorded once and later ticks preserve the first immutable snapshot", async () => {
  const f = fixture(new Error("unused"), undefined, "engine-b", false,
    { absent: true, reset: { currentOpen: 5 } });
  assert.equal((await f.execute()).status, "OK");
  assert.equal((await f.execute()).status, "OK");
  const events = f.writes.filter(write => write.table === "robot_v1_live_events" && write.data.event_type === "RESET_RECOVERED");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data.details, { previous_run_id: f.run.previous_run_id, open_positions: 5, resident_buy_count: 1 });
  const resolutions = f.writes.filter(write => write.table === "robot_v1_live_alerts" && write.filters.code === "COINOPS_LIVE_RESET_FAILED");
  assert.equal(resolutions.length, 1);
  for (const key of ["product_id", "tenant_id", "user_id", "operator_id", "exchange_account_id", "trading_engine_id"])
    assert.equal(resolutions[0].filters[key], f.run[key as keyof typeof f.run]);
});

test("reset milestone transient GET converges in the executor while persistent reads checkpoint and hard proof blocks locally", async () => {
  const transient = fixture(new Error("unused"), undefined, "engine-b", false,
    { absent: true, reset: { existing: true, readFailure: "once" } });
  assert.equal((await transient.execute()).status, "OK");
  assert.equal(transient.effects.arm, 1); assert.equal(transient.effects.reconcileOrder, 1);
  assert.equal(transient.writes.some(write => write.data.kill_switch), false);
  const stale = fixture(new Error("unused"), undefined, "engine-b", false,
    { absent: true, reset: { existing: true, readFailure: "persistent" } });
  assert.equal((await stale.execute()).status, "RETRY");
  assert.equal(stale.writes.some(write => write.data.kill_switch), false);
  const warning = stale.writes.find(write => write.data.code === "COINOPS_LIVE_TRANSIENT_LEDGER_READ")!;
  assert.equal((warning.data.details as Record<string, unknown>).stage, "AUDIT_EVENT");
  assert.equal((warning.data.details as Record<string, unknown>).read_path, "ledger/reset_recovery_milestone");
  for (const reset of [{ existing: true, readFailure: "hard" as const },
    { existing: true, changed: { trading_engine_id: "engine-a" } },
    { existing: true, changed: { event_type: "RECONCILED" } }]) {
    const bad = fixture(new Error("unused"), undefined, "engine-b", false, { absent: true, reset });
    await assert.rejects(bad.execute());
    assert.ok(bad.writes.filter(write => write.table === "trading_engines")
      .every(write => write.filters.id === "engine-b"));
    assert.equal(bad.writes.some(write => write.table === "robot_v1_live_events" && write.data.event_type === "RESET_RECOVERED"), false);
    assert.ok(bad.writes.some(write => write.data.kill_switch === true));
  }
});

test("a completed old budget hold settles before planning even when a separate balance/fee/gate hold remains", async () => {
  for (const next of ["QUOTE_BALANCE_HOLD", "BNB_FEE_BALANCE_HOLD", "KILL_SWITCH", "ENTRY_FILLED_DURING_REPLACEMENT"]) {
    const f = fixture(new Error("unused"), undefined, "engine-b", false, { next });
    assert.equal((await f.execute()).status, "OK");
    assert.equal(f.effects.arm, 1);
    assert.equal(f.effects.reconcileOrder, 1);
    assert.equal(f.writes.filter(write => write.table === "robot_v1_live_alerts"
      && write.filters.alert_key === `LIVE_RUN:${f.run.id}:ACCOUNT_ORDER_BUDGET`).length, 1);
    assert.equal(f.writes.some(write => write.data.kill_switch), false);
  }
});

test("settled SELL TP hold closes before the SQL priority guard for each engine; duplicate ticks do not resend anything", async () => {
  for (const engine of ["engine-a", "same-account-engine-b"]) {
    const f = fixture(new Error("unused"), undefined, engine, false, { sell: true, prioritySqlGuard: true });
    assert.equal((await f.execute()).status, "OK"); assert.equal((await f.execute()).status, "OK");
    const resolved = f.writes.filter(w => w.table === "robot_v1_live_alerts" && w.data.resolved_at
      && w.filters.alert_key === `LIVE_RUN:${f.run.id}:ACCOUNT_ORDER_BUDGET`);
    assert.equal(resolved.length, 1); assert.equal(resolved[0].filters["details->>side"], "SELL");
    assert.equal(resolved[0].filters.trading_engine_id, engine); assert.equal(f.effects.arm, 2);
    assert.equal(f.writes.some(w => w.data.kill_switch), false);
    assert.equal(f.writes.some(w => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts",
      "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(w.table)), false);
  }
});

test("missing ACK or TP protection never settles a SELL hold or reaches entry planning", async () => {
  for (const change of [{ pendingAck: true }, { protectionFailure: true }]) {
    const f = fixture(new Error("unused"), undefined, "engine-a", false, { sell: true, prioritySqlGuard: true, ...change });
    if (change.protectionFailure) await assert.rejects(f.execute(), /TP_UNPROTECTED/);
    else assert.equal((await f.execute()).status, "RETRY");
    assert.equal(f.effects.arm, 0);
    assert.equal(f.writes.some(w => w.table === "robot_v1_live_alerts" && w.data.resolved_at), false);
  }
});

test("normal advance metadata CAS 503 preserves diagnostic evidence without retrying its financial step", async () => {
  const f = fixture(new Error("unused"), undefined, "engine-b", false, { writeFailure: "transient" });
  await assert.rejects(f.execute(), /COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_RETRY/);
  assert.equal(f.effects.arm, 0, "metadata failure must stop before entry planning/dispatch");
  assert.equal(f.effects.reconcileOrder, 1, "metadata retry cannot replay order reconciliation");
  assert.equal(f.effects.protect, 1, "metadata retry cannot replay TP creation");
  const attempts = f.writes.filter(write => write.table === "robot_v1_live_alerts"
    && write.filters.alert_key === `LIVE_RUN:${f.run.id}:ACCOUNT_ORDER_BUDGET`);
  assert.equal(attempts.length, 2, "only exact metadata CAS receives a bounded retry");
  assert.equal(attempts[0].data.resolved_at, attempts[1].data.resolved_at, "one immutable resolution token");
  const critical = f.writes.find(write => write.table === "robot_v1_live_alerts"
    && write.data.alert_key === `LIVE_RUN:${f.run.id}:CRITICAL`)!;
  assert.equal(critical.data.trading_engine_id, "engine-b");
  assert.deepEqual(critical.data.details, { run_id: f.run.id, stage: "RESOLVE_ACCOUNT_BUDGET_ALERT", source: "ENGINE",
    root_code: "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_RETRY", metadata_path: "alert/account_budget/resolve",
    metadata_attempts: 2, http_status: 503, provider_code: "PGRST001" });
  assert.ok(f.writes.filter(write => write.table === "trading_engines")
    .every(write => write.filters.id === "engine-b" && write.data.kill_switch));
  assert.equal(f.writes.some(write => ["robot_v1_live_orders", "robot_v1_live_slots", "robot_v1_live_slot_accounts",
    "robot_v1_strategy_decisions", "account_order_budget_reservations"].includes(write.table)), false);
  const release = f.writes.find(write => write.table === "robot_v1_live_runs" && write.data.lease_owner === null)!;
  assert.equal(release.data.last_error, "COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_RESOLVE_RETRY");
  assert.equal(release.data.last_reconciled_at, undefined, "metadata failure cannot fabricate completed freshness");
  assert.equal(JSON.stringify(critical).includes("Private provider payload"), false);
});

test("metadata permission failure is fail-closed and never converted into GET or financial retry", async () => {
  const f = fixture(new Error("unused"), undefined, "engine-a", false, { writeFailure: "permission" });
  await assert.rejects(f.execute(), /COINOPS_LIVE_ACCOUNT_BUDGET_ALERT_WRITE_FAILED/);
  assert.equal(f.effects.arm, 0);
  assert.equal(f.effects.reconcileOrder, 1);
  assert.equal(f.writes.filter(write => write.table === "robot_v1_live_alerts"
    && write.filters.alert_key === `LIVE_RUN:${f.run.id}:ACCOUNT_ORDER_BUDGET`).length, 1);
  const critical = f.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.severity === "CRITICAL")!;
  assert.equal((critical.data.details as Record<string, unknown>).metadata_path, "alert/account_budget/resolve");
  assert.equal((critical.data.details as Record<string, unknown>).provider_code, "42501");
  assert.equal(f.writes.some(write => write.data.code === "COINOPS_LIVE_TRANSIENT_LEDGER_READ"), false);
  assert.equal(f.writes.some(write => write.data.kill_switch === false), false);
});

test("normal final audit transient or lost acknowledgement converges without replaying trading or invoking Watchdog", async () => {
  for (const auditFailure of ["once", "committed"] as const) {
    const f = fixture(new Error("unused"), undefined, "engine-b", false, { absent: true, auditFailure });
    assert.equal((await f.execute()).status, "OK");
    assert.equal(f.effects.arm, 1); assert.equal(f.effects.reconcileOrder, 1);
    assert.equal(f.effects.auditWrites, auditFailure === "once" ? 2 : 1);
    assert.equal(f.writes.some(write => write.data.kill_switch), false);
    assert.equal(f.writes.some(write => write.table === "robot_v1_live_alerts" && write.data.severity === "CRITICAL"), false);
    const auditWrites = f.writes.filter(write => write.table === "robot_v1_live_events");
    assert.ok(auditWrites.every(write => write.data.event_key === auditWrites[0].data.event_key));
    assert.equal(f.writes.find(write => write.table === "robot_v1_live_runs"
      && write.data.lease_owner === null)!.data.last_error, null);
  }
});

test("final audit exhaustion preserves sanitized exact metadata and engine-local financial gates", async () => {
  for (const auditFailure of ["persistent", "hard"] as const) {
    const f = fixture(new Error("unused"), undefined, "engine-b", false, { absent: true, auditFailure });
    await assert.rejects(f.execute(), /COINOPS_LIVE_EVENT_PERSIST_FAILED/);
    assert.equal(f.effects.arm, 1); assert.equal(f.effects.reconcileOrder, 1);
    assert.equal(f.effects.auditWrites, auditFailure === "persistent" ? 2 : 1);
    const alert = f.writes.find(write => write.table === "robot_v1_live_alerts" && write.data.severity === "CRITICAL")!;
    const details = alert.data.details as Record<string, unknown>;
    assert.equal(details.stage, "AUDIT_EVENT"); assert.equal(details.root_code, "COINOPS_LIVE_EVENT_PERSIST_FAILED");
    assert.equal(details.audit_phase, "WRITE"); assert.equal(details.audit_event_type, "RECONCILED");
    assert.equal(details.audit_attempts, auditFailure === "persistent" ? 2 : 1);
    assert.equal(details.audit_reason, auditFailure === "persistent" ? "TRANSIENT_EXHAUSTED" : "HARD_PROVIDER");
    assert.equal(details.audit_http_status, auditFailure === "persistent" ? 503 : 403);
    assert.equal(details.audit_provider_code, auditFailure === "persistent" ? "PGRST003" : "42501");
    assert.match(String(details.audit_event_key), /^RECONCILED:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.doesNotMatch(JSON.stringify(details), /PRIVATE_AUDIT_PROVIDER_PAYLOAD/);
    assert.ok(f.writes.filter(write => write.table === "trading_engines")
      .every(write => write.filters.id === "engine-b" && write.data.kill_switch === true));
  }
});
