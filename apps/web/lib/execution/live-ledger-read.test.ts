import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import ts from "typescript";
import { assertPhysicalLedger, boundedLedgerRead, observeLedgerRecord, observeLedgerRows } from "./live-ledger-read.ts";
import * as readErrors from "./live-read-error.ts";
import { mayRecoverReadOutage, verifiedReadRecoveryAlert } from "./live-read-recovery.ts";
import { completeLedgerRead } from "./complete-ledger-read.ts";
import { decodeCompactLedgerOrdersV4, knownLiveLedgerDictionarySha256, withLiveLedgerDictionaryScope } from "./live-ledger-dictionary-scope.ts";
import { readLiveExposure } from "./live-exposure-read.ts";
import { resolveAccountBudgetAlert, AccountBudgetAlertResolutionError } from "./live-account-budget-alert.ts";
import * as slotTopology from "./engine-slot-topology.ts";

const physical = () => Array.from({ length: 25 }, (_, i) => ({ slot_number: i + 1 }));

test("SDK521 compact snapshot GET retries once; exhaustion preserves numeric evidence without retrying a write", async () => {
  for (const restored of [true, false]) {
    let requests = 0;
    const snapshot = { slots: physical(), orders: [], accounts: [] };
    const client = createClient("https://offline.invalid", "offline-fixture-not-a-secret", {
      db: { schema: "coinops" }, auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (_url, init) => {
        assert.equal(init?.method, "GET"); assert.equal(init?.body, undefined);
        return ++requests === 2 && restored ? Response.json(snapshot)
          : new Response("<html>PRIVATE_ORIGIN_FAILURE</html>", { status: 521 });
      } },
    });
    const read = () => boundedLedgerRead((deadline, attempt) => observeLedgerRecord("run_snapshot",
      client.rpc("read_live_ledger_snapshot_compact_v4", { p_run_id: "fixture" }, { get: true })
        .abortSignal(deadline), deadline, attempt, "SNAPSHOT_MISSING"));
    if (restored) assert.deepEqual(await read(), snapshot);
    else await assert.rejects(read(), error => {
      assert.ok(error instanceof readErrors.LiveReadUnavailable);
      assert.equal(error.httpStatus, 521); assert.equal(error.attempts, 2);
      assert.equal(error.path, "ledger/run_snapshot");
      assert.equal(error.providerCode, null);
      assert.ok(!JSON.stringify(readErrors.liveFailureEvidence(error, "RECONCILE_ORDERS", "LIVE_CRON")).includes("PRIVATE"));
      return true;
    });
    assert.equal(requests, 2);
  }
});

test("521 cannot mask permission/schema/auth/provider errors or become a financial retry", async () => {
  for (const code of ["42501", "42P01", "PGRST301", "PGRST003"]) {
    let calls = 0;
    await assert.rejects(boundedLedgerRead((deadline, attempt) => {
      calls++;
      return observeLedgerRows("run_snapshot", Promise.resolve({ data: null, error: { code }, status: 521 }), deadline, attempt);
    }), readErrors.LiveLedgerReadFailed);
    assert.equal(calls, 1);
  }
  assert.equal(readErrors.retryableObservation(new readErrors.ExecutorHttpError("EXECUTOR_HTTP_521", 521)), false);
});

test("SDK525 GET retries once with a fresh complete snapshot; exhaustion keeps typed evidence", async () => {
  for (const recover of [true, false]) {
    let requests = 0;
    const client = createClient("https://offline.invalid", "offline-fixture-not-a-secret", {
      db: { schema: "coinops" }, auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (_url, init) => {
        assert.equal(init?.method, "GET"); assert.equal(init?.body, undefined);
        requests++;
        return requests === 2 && recover
          ? new Response(JSON.stringify(physical()), { status: 200, headers: { "content-type": "application/json" } })
          : new Response("<html>PRIVATE_TLS_FAILURE</html>", { status: 525, headers: { "content-type": "text/html" } });
      } },
    });
    const read = () => boundedLedgerRead((deadline, attempt) => observeLedgerRows("slots",
      client.from("robot_v1_live_slots").select("slot_number").abortSignal(deadline), deadline, attempt));
    if (recover) assert.deepEqual(await read(), physical());
    else await assert.rejects(read(), error => {
      assert.ok(error instanceof readErrors.LiveReadUnavailable);
      assert.equal(error.httpStatus, 525); assert.equal(error.attempts, 2);
      assert.equal(error.path, "ledger/slots");
      assert.ok(!JSON.stringify(readErrors.liveFailureEvidence(error, "RECONCILE_ORDERS", "LIVE_CRON")).includes("PRIVATE"));
      return true;
    });
    assert.equal(requests, 2);
  }
});

test("525 never overrides a DB permission/schema code;526 certificate failures remain hard", async () => {
  for (const [status, code] of [[525, "42501"], [525, "42P01"], [525, "PGRST301"], [525, "PGRST003"], [526, ""]] as const) {
    let calls = 0;
    await assert.rejects(boundedLedgerRead((deadline, attempt) => {
      calls++; return observeLedgerRows("slots", Promise.resolve({ data: null, error: { code }, status }), deadline, attempt);
    }), readErrors.LiveLedgerReadFailed);
    assert.equal(calls, 1);
  }
});

test("503/connection/timeout reads retry a complete snapshot once; provider evidence is sanitized", async () => {
  for (const error of [{ code: "PGRST003", status: 504 }, { code: "08006", status: 503 },
    { code: "57014", status: 500 }, { code: "", status: 503 }, { code: "", status: 0 }]) {
    let calls = 0;
    const rows = await boundedLedgerRead(async (deadline, attempt) => {
      calls++;
      return observeLedgerRows("orders", Promise.resolve(calls === 1
        ? { data: null, error: { code: error.code, message: "TypeError: fetch failed PRIVATE", details: "PRIVATE" }, status: error.status }
        : { data: [{ id: "own" }], error: null, status: 200 }), deadline, attempt);
    });
    assert.deepEqual(rows, [{ id: "own" }]); assert.equal(calls, 2);
  }
  let calls = 0;
  await assert.rejects(boundedLedgerRead(async (deadline, attempt) => {
    calls++;
    return observeLedgerRows("slots", Promise.resolve({ data: null,
      error: { code: "PGRST003", message: "PRIVATE" }, status: 504 }), deadline, attempt);
  }), error => {
    assert.ok(error instanceof readErrors.LiveReadUnavailable);
    assert.equal(error.attempts, 2); assert.equal(error.path, "ledger/slots");
    const evidence = readErrors.liveFailureEvidence(error, "RECONCILE_ORDERS", "LIVE_CRON");
    assert.equal(evidence.provider_code, "PGRST003");
    assert.equal(evidence.http_status, 504); assert.ok(!JSON.stringify(evidence).includes("PRIVATE"));
    return true;
  });
  assert.equal(calls, 2);
});

test("SDK status-zero rejection while consuming order rows retries the GET without exposing the cause", async () => {
  for (const restored of [true, false]) {
    let requests = 0;
    const rows = [{ id: "own-order" }];
    const client = createClient("https://offline.invalid", "offline-fixture-not-a-secret", {
      db: { schema: "coinops" }, auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (_url, init) => {
        assert.equal(init?.method, "GET");
        assert.equal(init?.body, undefined);
        if (++requests === 2 && restored) return Response.json(rows);
        return new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError("terminated: PRIVATE_FIXTURE")); },
        }), { headers: { "content-type": "application/json" } });
      } },
    });
    const read = () => boundedLedgerRead((deadline, attempt) => observeLedgerRows("orders",
      client.from("robot_v1_live_orders").select("id").abortSignal(deadline), deadline, attempt));
    if (restored) assert.deepEqual(await read(), rows);
    else await assert.rejects(read(), error => {
      assert.ok(error instanceof readErrors.LiveReadUnavailable);
      assert.deepEqual(readErrors.liveFailureEvidence(error, "RECONCILE_ORDERS", "LIVE_CRON"), {
        source: "ENGINE", stage: "RECONCILE_ORDERS", root_code: "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE",
        read_path: "ledger/orders", read_attempts: 2, http_status: 0,
      });
      return true;
    });
    assert.equal(requests, 2);
  }
});

test("status zero with an upstream code or an unrecognized envelope remains fail-closed", async () => {
  const sdk = { success: false, data: null, count: null, status: 0, statusText: "" };
  for (const result of [
    { ...sdk, error: { code: "42501", message: "TypeError: fetch failed" } },
    { ...sdk, success: undefined, error: { code: "", message: "TypeError: terminated" } },
  ]) {
    await assert.rejects(observeLedgerRows("orders", Promise.resolve(result),
      AbortSignal.timeout(5_000), 1), readErrors.LiveLedgerReadFailed);
  }
});

test("a 200 response with invalid order JSON retries only the observation and discards the payload", async () => {
  for (const restored of [true, false]) {
    let requests = 0;
    const rows = [{ id: "own-order" }];
    const client = createClient("https://offline.invalid", "offline-fixture-not-a-secret", {
      db: { schema: "coinops" }, auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (_url, init) => {
        assert.equal(init?.method, "GET");
        assert.equal(init?.body, undefined);
        if (++requests === 2 && restored) return Response.json(rows);
        return new Response('{"PRIVATE_FIXTURE":', { status: 200 });
      } },
    });
    const read = () => boundedLedgerRead((deadline, attempt) => observeLedgerRows("orders",
      client.from("robot_v1_live_orders").select("id").abortSignal(deadline), deadline, attempt));
    if (restored) assert.deepEqual(await read(), rows);
    else await assert.rejects(read(), error => {
      assert.ok(error instanceof readErrors.LiveReadUnavailable);
      const evidence = readErrors.liveFailureEvidence(error, "LOAD_LEDGER", "LIVE_CRON");
      assert.deepEqual(evidence, { stage: "LOAD_LEDGER", source: "ENGINE",
        root_code: "COINOPS_LIVE_LEDGER_READ_UNAVAILABLE", read_path: "ledger/orders",
        read_attempts: 2, http_status: 200 });
      assert.ok(!JSON.stringify(error).includes("PRIVATE_FIXTURE"));
      return true;
    });
    assert.equal(requests, 2);
  }
});

test("other reads, coded responses and non-collection order data remain fail-closed", async () => {
  const envelope = { data: null, error: { message: "invalid JSON" }, status: 200, count: null, success: false };
  const deadline = AbortSignal.timeout(5_000);
  await assert.rejects(observeLedgerRows("slots", Promise.resolve(envelope), deadline, 1), readErrors.LiveLedgerReadFailed);
  await assert.rejects(observeLedgerRows("orders", Promise.resolve({
    ...envelope, error: { message: "permission denied", code: "42501" },
  }), deadline, 1), readErrors.LiveLedgerReadFailed);
  await assert.rejects(observeLedgerRows("orders", Promise.resolve({
    ...envelope, error: null, data: { unexpected: true } as unknown as { id: string }[],
  }), deadline, 1), /LEDGER_INCOMPLETE/);
});

test("singleton GET passes SDK rejection evidence through and distinguishes a missing row", async () => {
  const row = { id: "own-operator" };
  let requests = 0;
  const read = () => boundedLedgerRead((deadline, attempt) => observeLedgerRecord("operator",
    Promise.resolve(++requests === 1
      ? { success: false, data: null, count: null, status: 0, statusText: "",
        error: { code: "", message: "TypeError: terminated" } }
      : { data: row, error: null, status: 200 }),
    deadline, attempt, "OPERATOR_MISSING"));
  assert.deepEqual(await read(), row);
  assert.equal(requests, 2);
  await assert.rejects(observeLedgerRecord("operator",
    Promise.resolve({ data: null, error: null, status: 200 }),
    AbortSignal.timeout(5_000), 1, "OPERATOR_MISSING"), /OPERATOR_MISSING/);
});

test("own expired read deadline retries; permission/schema errors never inherit timeout treatment", async () => {
  const expired = AbortSignal.abort();
  await assert.rejects(observeLedgerRows("slots", Promise.resolve({ data: null,
    error: { code: "", message: "TimeoutError: private" }, status: 0 }), expired, 1), readErrors.LiveReadUnavailable);
  for (const code of ["42501", "PGRST301", "42P01", "PGRST204", "UNKNOWN_PRIVATE"]) {
    let calls = 0;
    await assert.rejects(boundedLedgerRead(async () => {
      calls++;
      return observeLedgerRows("orders", Promise.resolve({ data: null,
        error: { code, message: "PRIVATE" }, status: 503 }), expired, 1);
    }), readErrors.LiveLedgerReadFailed);
    assert.equal(calls, 1);
  }
  await assert.rejects(observeLedgerRows("slots", Promise.resolve({ data: null,
    error: { code: "PGRST003" }, status: 403 }), expired, 1), readErrors.LiveLedgerReadFailed);
});

test("SDK HTTP 400 envelopes without a provider code remain one fail-closed monthly GET, never a transient retry", async () => {
  // These are synthetic possibilities, not a reconstruction of the historical
  // upstream body. The incident retained HTTP 400 but no provider code/body.
  const envelopes = [
    { body: "<html><body>PRIVATE_FIXTURE</body></html>", contentType: "text/html" },
    { body: "PRIVATE_FIXTURE", contentType: "text/plain" },
    { body: "", contentType: "text/plain" },
    { body: JSON.stringify({ message: "PRIVATE_FIXTURE" }), contentType: "application/json" },
    { body: JSON.stringify("PRIVATE_FIXTURE"), contentType: "application/json" },
  ];
  for (const envelope of envelopes) {
    let requests = 0;
    const client = createClient("https://offline.invalid", "offline-fixture-not-a-secret", {
      db: { schema: "coinops" }, auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (_input, init) => {
        requests++;
        assert.equal(init?.method, "GET");
        assert.equal(init?.body, undefined);
        return new Response(envelope.body, { status: 400,
          headers: { "content-type": envelope.contentType } });
      } },
    });
    await assert.rejects(boundedLedgerRead((deadline, attempt) => observeLedgerRows("monthly_gains",
      client.from("robot_v1_slot_gain_totals").select("slot_number,monthly_gain_count")
        .eq("trading_engine_id", "00000000-0000-0000-0000-000000000001").abortSignal(deadline),
      deadline, attempt)), error => {
      assert.ok(error instanceof readErrors.LiveLedgerReadFailed);
      assert.equal(error.path, "ledger/monthly_gains");
      assert.equal(error.httpStatus, 400);
      assert.equal(error.attempts, 1);
      assert.equal(error.providerCode, null);
      const evidence = readErrors.liveFailureEvidence(error, "RECYCLE_SLOTS", "LIVE_CRON");
      assert.equal(evidence.root_code, "COINOPS_LIVE_LEDGER_READ_FAILED");
      assert.equal(evidence.http_status, 400);
      assert.equal(evidence.read_path, "ledger/monthly_gains");
      assert.equal(evidence.read_attempts, 1);
      assert.equal("provider_code" in evidence, false);
      assert.ok(!JSON.stringify(evidence).includes("PRIVATE_FIXTURE"));
      return true;
    });
    assert.equal(requests, 1);
  }
});

test("a later healthy reconciliation cannot automatically release the observed HTTP 400 monthly read failure", () => {
  const failure = new readErrors.LiveLedgerReadFailed("ledger/monthly_gains", 1, 400, null);
  const alert = { alert_key: "LIVE_RUN:run-a:CRITICAL", code: failure.message,
    first_seen_at: "2026-10-15T10:47:18.304891Z", last_seen_at: "2026-10-15T10:47:18.297Z",
    details: readErrors.liveFailureEvidence(failure, "RECYCLE_SLOTS", "LIVE_CRON") };
  assert.equal(mayRecoverReadOutage("ACTIVE", "OK", alert.code, alert.details), false);
  assert.throws(() => verifiedReadRecoveryAlert("ACTIVE", "run-a", [alert]),
    /COINOPS_LIVE_RECOVERY_INCIDENT_CHANGED/);
  assert.ok(!JSON.stringify(alert).includes("PRIVATE_FIXTURE"));
});

test("successful missing/null/malformed physical rows remain fail-closed, never an observation retry", async () => {
  for (const rows of [physical().slice(1), [...physical().slice(1), { slot_number: 2 }],
    [...physical().slice(1), { slot_number: 26 }]]) {
    let calls = 0;
    await assert.rejects(boundedLedgerRead(async () => { calls++; assertPhysicalLedger(rows); }), /LEDGER_INCOMPLETE/);
    assert.equal(calls, 1);
  }
  assert.doesNotThrow(() => assertPhysicalLedger(physical()));
  await assert.rejects(observeLedgerRows("orders", Promise.resolve({ data: null, error: null }),
    AbortSignal.timeout(5_000), 1), /LEDGER_INCOMPLETE/);
});

/** Real runRows, stubbed GET builders only. No financial or network boundary is available. */
function fixture(engine: string, failures: Record<string, { code: string; status: number }> = {}, manyOrders = false) {
  const scope = { tenant_id: "tenant", product_id: "product", user_id: "user", operator_id: "operator",
    exchange_account_id: "same-account", trading_engine_id: engine, executor_shard_id: engine === "a" ? "executor-02" : "executor-03" };
  const run = { ...scope, id: `run-${engine}`, engine: scope };
  const reads: string[] = [], attempts: Record<string, number> = {};
  const rows: Record<string, Record<string, unknown>[]> = {
    robot_v1_live_slots: physical().map(row => ({ ...scope, ...row, id: `${engine}:slot:${row.slot_number}` })),
    robot_v1_live_slot_accounts: physical().map(row => ({ ...scope, ...row })),
    robot_v1_live_orders: Array.from({ length: manyOrders ? 1201 : 1 }, (_, i) => ({ ...scope, id: `${engine}:order:${i}` })),
  };
  const service = { rpc(name: string, args: Record<string, string>, options: { get: boolean }) {
    assert.equal(name, "read_live_ledger_snapshot_compact_v4"); assert.deepEqual(options, { get: true });
    assert.deepEqual(args, { p_run_id: run.id, p_tenant_id: scope.tenant_id, p_engine_id: engine });
    reads.push(name); const attempt = attempts[name] = (attempts[name] ?? 0) + 1;
    const failure = failures[name];
    return { abortSignal: async (signal: AbortSignal) => {
      assert.ok(signal instanceof AbortSignal);
      return failure && attempt === 1 ? { data: null, error: { code: failure.code }, status: failure.status }
        : { data: { slots: rows.robot_v1_live_slots, accounts: rows.robot_v1_live_slot_accounts,
          transport_version: 4, dictionary_sha256: "a".repeat(64), dictionary_unchanged: false, dictionary_scope: { run_id: run.id, tenant_id: scope.tenant_id, trading_engine_id: engine }, order_configs: [[null, null, null]], price_sources: [], priority_assignments: [], orders: rows.robot_v1_live_orders.slice(0, 500)
            .map(row => ({ ...row, config_snapshot_ref: 0 })) }, error: null, status: 200 };
    } };
  }, from(table: string) {
    const filters: Record<string, unknown> = {}; let range: [number, number] | null = null;
    const chain = { select: () => chain, order: () => chain, abortSignal: () => chain,
      eq: (key: string, value: unknown) => { filters[key] = value; return chain; },
      range: (start: number, end: number) => { range = [start, end]; return chain; },
      then: (resolve: (result: unknown) => unknown) => {
        assert.equal(filters.trading_engine_id, engine); assert.equal(filters.tenant_id, "tenant");
        reads.push(table); const attempt = attempts[table] = (attempts[table] ?? 0) + 1;
        const failure = failures[table];
        const result = failure && attempt === 1 ? { data: null, error: { code: failure.code }, status: failure.status }
          : { data: range ? rows[table].slice(range[0], range[1] + 1) : rows[table], error: null, status: 200 };
        return Promise.resolve(result).then(resolve);
      } };
    return chain;
  } };
  const deps: Record<string, unknown> = { "./live-read-error": readErrors,
    "./live-ledger-dictionary-scope": { decodeCompactLedgerOrdersV4, knownLiveLedgerDictionarySha256, withLiveLedgerDictionaryScope },
    "./engine-slot-topology": slotTopology,
    "./live-account-budget-alert": { resolveAccountBudgetAlert, AccountBudgetAlertResolutionError },
    "./live-exposure-read": { readLiveExposure },
    "./live-ledger-read": { boundedLedgerRead, observeLedgerRecord, observeLedgerRows, assertPhysicalLedger },
    "./complete-ledger-read": { completeLedgerRead }, "./operator-context": { assertRowEngine: (row: Record<string, unknown>) => {
      assert.equal(row.trading_engine_id, engine); assert.equal(row.exchange_account_id, "same-account");
    } } };
  const compiled = ts.transpileModule(readFileSync(new URL("./robot-v1-live-server.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", compiled + "\nexports.readLedger = runRows;")((name: string) => deps[name] ?? {}, exports);
  return { reads, rows, read: () => (exports.readLedger as (s: unknown, r: unknown) => Promise<{ orders: { id: string }[] }>)(service, run) };
}

test("real runRows pages full history, retries a complete read and isolates the same account cross-shard", async () => {
  for (const engine of ["a", "b"]) {
    const f = fixture(engine, { robot_v1_live_orders: { code: "PGRST003", status: 504 } }, true);
    const ledger = await f.read();
    assert.equal(ledger.orders.length, 1201);
    assert.ok(ledger.orders.every(row => row.id.startsWith(`${engine}:`)));
    assert.deepEqual(f.reads, ["read_live_ledger_snapshot_compact_v4", "robot_v1_live_orders", "read_live_ledger_snapshot_compact_v4",
      "robot_v1_live_orders", "robot_v1_live_orders"]);
  }
});

test("each stage reads new ledger data in one GET for the first page", async () => {
  const f = fixture("a");
  assert.equal((await f.read()).orders.length, 1);
  f.rows.robot_v1_live_orders.push({ ...f.rows.robot_v1_live_orders[0], id: "a:new" });
  assert.equal((await f.read()).orders.length, 2);
  assert.deepEqual(f.reads, ["read_live_ledger_snapshot_compact_v4", "read_live_ledger_snapshot_compact_v4"]);
});

test("a snapshot permission error or incomplete physical data cannot pass", async () => {
  const f = fixture("a", { read_live_ledger_snapshot_compact_v4: { code: "42501", status: 403 } });
  await assert.rejects(f.read(), readErrors.LiveLedgerReadFailed);
  assert.equal(f.reads.length, 1);
  const missing = fixture("b"); missing.rows.robot_v1_live_slots.pop();
  await assert.rejects(missing.read(), /LEDGER_INCOMPLETE/);
});
