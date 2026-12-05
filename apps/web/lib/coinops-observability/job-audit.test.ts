import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { observeOperationalJob, summarizeJobResponse, type JobAudit, type OperationalJob } from "./job-audit.ts";

const request = new Request("https://fixture.invalid/cron", { headers: { authorization: "Bearer fixture" } });
const observation = () => {
  const saved: JobAudit[] = []; let errors = 0, tick = 1_800_000_000_000;
  return { saved, errors: () => errors, dependencies: {
    authorized: (input: Request) => input.headers.get("authorization") === "Bearer fixture",
    persist: async (value: JobAudit) => { saved.push(value); }, failure: () => { errors++; },
    now: () => tick += 20, rss: () => 500_000_000, uuid: () => "11111111-1111-4111-8111-111111111111", release: "a".repeat(40),
  } };
};
test("records one compact outcome and returns the same response/body; no order or identity payload", async () => {
  const fixture = observation(); let executions = 0;
  const body = { status: "COMPLETED", reports: [{ status: "OK", run_id: "private-run", price: 90, secret: "never-save" }], balance: 1000 };
  const response = Response.json(body);
  const result = await observeOperationalJob(request, "live-execution", async () => { executions++; return response; }, fixture.dependencies);
  assert.equal(result, response); assert.deepEqual(await result.json(), body); assert.equal(executions, 1);
  assert.equal(fixture.saved.length, 1);
  assert.deepEqual(fixture.saved[0], { invocation_id: "11111111-1111-4111-8111-111111111111", job_name: "live-execution",
    release_sha: "a".repeat(40), started_at: new Date(1_800_000_000_020).toISOString(), duration_ms: 20,
    rss_bytes: 500_000_000, http_status: 200, outcome: "SUCCEEDED", engine_count: 1, report_counts: { OK: 1 }, error_codes: [] });
  assert.doesNotMatch(JSON.stringify(fixture.saved), /private-run|never-save|balance|price/);
});
test("unauthenticated call keeps existing auth response without persistence", async () => {
  const fixture = observation(); const response = new Response(null, { status: 401 });
  const result = await observeOperationalJob(new Request("https://fixture.invalid"), "coinops-push", async () => response, fixture.dependencies);
  assert.equal(result, response); assert.deepEqual(fixture.saved, []);
});
test("backend and telemetry failures do not retry, replace the response, or leak raw errors", async () => {
  const fixture = observation(); let executions = 0;
  fixture.dependencies.persist = async () => { throw new Error("private-provider-payload"); };
  const response = Response.json({ error: "COINOPS_FIXTURE_FAILURE" }, { status: 503 });
  assert.equal(await observeOperationalJob(request, "coinops-capacity", async () => { executions++; return response; }, fixture.dependencies), response);
  assert.equal(executions, 1); assert.equal(fixture.errors(), 1);
});
test("unhandled execution preserves exact exception and records only allowlisted code", async () => {
  const fixture = observation(); const error = new Error("Bearer very-private-secret"); let executions = 0;
  await assert.rejects(observeOperationalJob(request, "coinops-watchdog", async () => { executions++; throw error; }, fixture.dependencies), value => value === error);
  assert.equal(executions, 1); assert.equal(fixture.saved[0].http_status, 500);
  assert.equal(fixture.saved[0].outcome, "FAILED"); assert.deepEqual(fixture.saved[0].error_codes, ["COINOPS_JOB_UNHANDLED"]);
});
test("failed measurement/logging cannot change successful execution", async () => {
  const fixture = observation(), response = Response.json({ status: "OK" });
  fixture.dependencies.rss = () => { throw new Error("measurement-failed"); };
  fixture.dependencies.failure = () => { throw new Error("logger-failed"); };
  assert.equal(await observeOperationalJob(request, "live-monitor", async () => response, fixture.dependencies), response);
});
test("summary filters unknown counts/codes, deduplicates and bounds records", () => {
  assert.equal(summarizeJobResponse({ status: "COMPLETED" }).engine_count, null);
  const summary = summarizeJobResponse({ status: "PARTIAL_FAILURE", error: "secret message", reports: [
    { status: "OK", code: "COINOPS_FIXTURE" }, { status: "OK", code: "COINOPS_FIXTURE" },
    { status: "user@example.invalid", code: "Bearer hidden" }, { status: "FAILED", code: "EXECUTOR_UNAVAILABLE" },
  ] });
  assert.deepEqual(summary, { engine_count: 4, report_counts: { OK: 2, UNKNOWN: 1, FAILED: 1 },
    error_codes: ["COINOPS_FIXTURE", "EXECUTOR_UNAVAILABLE"], degraded: true, disabled: false });
  assert.equal(summarizeJobResponse({ reports: Array.from({ length: 10_010 }, () => ({ status: "OK" })) }).engine_count, 10_000);
});
test("response status/partial failure/disabled are kept distinct; release is hash-only", async () => {
  for (const [body, status, outcome] of [[{ status: "PARTIAL_FAILURE" }, 200, "DEGRADED"],
    [{ status: "DISABLED" }, 200, "DISABLED"], [{ error: "COINOPS_FIXTURE" }, 503, "FAILED"]] as const) {
    const fixture = observation(); fixture.dependencies.release = "unsafe/deployment?secret=value";
    await observeOperationalJob(request, "live-execution", async () => Response.json(body, { status }), fixture.dependencies);
    assert.equal(fixture.saved[0].outcome, outcome); assert.equal(fixture.saved[0].release_sha, null);
  }
});
test("all critical routes wrap one existing authenticated handler and retain their cadence/configuration", () => {
  for (const job of ["live-execution", "live-monitor", "coinops-watchdog", "coinops-capacity", "coinops-push"] as OperationalJob[]) {
    const source = readFileSync(new URL(`../../app/api/cron/${job}/route.ts`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`auditOperationalCron\\(request, "${job}", \\(\\) =>[\\s\\S]*?(?:handleLiveCron|runCron)\\(`));
    assert.equal((source.match(/auditOperationalCron\(request/g) ?? []).length, 1);
    assert.doesNotMatch(source, /setInterval|setTimeout|trading_enabled|kill_switch/);
  }
});
