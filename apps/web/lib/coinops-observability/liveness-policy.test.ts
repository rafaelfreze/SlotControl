import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { observeCronContinuity, serviceHealthResponse, technicalDeliveryOutcome } from "./liveness-policy.ts";

const request = new Request("https://fixture.invalid", { headers: { authorization: "Bearer fixture" } });
const fixture = () => {
  const calls: string[] = []; let tick = 0;
  return { calls, dependencies: { authorized: (r: Request) => r.headers.get("authorization") === "Bearer fixture",
    before: async () => { calls.push("BEFORE"); }, after: async () => { calls.push("AFTER"); },
    failure: () => { calls.push("DIAGNOSTIC_FAILED"); }, now: () => tick += 100 } };
};
test("observer runs before a broken dynamic business import, preserves error and still delivers once", async () => {
  const state = fixture(), error = new Error("Module failed to import");
  await assert.rejects(observeCronContinuity(request, async () => { state.calls.push("BUSINESS_IMPORT"); throw error; }, state.dependencies), e => e === error);
  assert.deepEqual(state.calls, ["BEFORE", "BUSINESS_IMPORT", "AFTER"]);
});
test("unauthorized request has no observation/delivery side effects", async () => {
  const state = fixture(), response = new Response(null, { status: 401 });
  assert.equal(await observeCronContinuity(new Request("https://fixture.invalid"), async () => response, state.dependencies), response);
  assert.deepEqual(state.calls, []);
});
test("unavailable observer or delivery cannot alter/retry business work", async () => {
  const state = fixture(), response = Response.json({ result: "unchanged" }); let executions = 0;
  state.dependencies.before = async () => { throw new Error("private database detail"); };
  state.dependencies.after = async () => { throw new Error("private endpoint detail"); };
  const result = await observeCronContinuity(request, async () => { executions++; return response; }, state.dependencies);
  assert.equal(result, response); assert.equal(executions, 1);
  assert.deepEqual(state.calls, ["DIAGNOSTIC_FAILED", "DIAGNOSTIC_FAILED"]);
});
test("no notification work is started inside the last fifteen seconds of a 60s route", async () => {
  const state = fixture(); let reads = 0;
  state.dependencies.now = () => reads++ ? 45_000 : 0;
  await observeCronContinuity(request, async () => Response.json({ ok: true }), state.dependencies);
  assert.deepEqual(state.calls, ["BEFORE"]);
});
test("only a proven HTTP rejection can be scheduled for a bounded retry", () => {
  assert.deepEqual(technicalDeliveryOutcome(503), { outcome: "REJECTED", providerStatus: 503 });
  for (const value of [null, 200, 0, 600, NaN, 503.5])
    assert.deepEqual(technicalDeliveryOutcome(value), { outcome: "UNKNOWN", providerStatus: null });
});
test("public health exposes only OK/UNAVAILABLE and never reflects private evidence", async () => {
  for (const [status, expected] of [["OK", 200], ["WARMING_UP", 200], ["UNKNOWN", 503], ["UNAVAILABLE", 503], ["FAILED", 503]]) {
    let reads = 0;
    const response = await serviceHealthResponse(async () => { reads++; return { status, tenant_id: "private-tenant", jobs: [{ secret: "never-expose" }] }; });
    assert.equal(reads, 1); assert.equal(response.status, expected); assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: expected === 200 ? "OK" : "UNAVAILABLE" });
  }
  const response = await serviceHealthResponse(async () => { throw new Error("postgres://secret@private-host"); });
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { status: "UNAVAILABLE" });
  assert.equal((await serviceHealthResponse(async () => null)).status, 503);
});
test("static route imports remain independent from Strategy Engine, capacity and financial execution", () => {
  const base = fileURLToPath(new URL("../../", import.meta.url));
  function graph(entry: string) {
    const seen = new Set<string>();
    function visit(file: string) {
      if (seen.has(file)) return;
      seen.add(file); const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/^import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)) {
        const specifier = match[1];
        if (!specifier.startsWith(".") && !specifier.startsWith("@/")) continue;
        const stem = specifier.startsWith("@/") ? resolve(base, specifier.slice(2)) : resolve(dirname(file), specifier);
        const child = [stem, `${stem}.ts`, `${stem}.tsx`].find(p => existsSync(p) && statSync(p).isFile());
        if (child) visit(child);
      }
    }
    visit(resolve(base, entry)); return [...seen].join("\n");
  }
  for (const job of ["coinops-push", "coinops-capacity"]) {
    const imports = graph(`app/api/cron/${job}/route.ts`);
    assert.doesNotMatch(imports, /robot-v1-live-server|strategy-engine|capacity-server|live-executor-transport/);
    const source = readFileSync(resolve(base, `app/api/cron/${job}/route.ts`), "utf8");
    assert.match(source, new RegExp(`observeControlPlaneCron\\(request, "${job}"`));
    assert.match(source, /await import\(|import\(.*\)\.then/);
  }
  const publicGraph = graph("app/api/coinops-service-health/route.ts");
  assert.doesNotMatch(publicGraph, /coinops-notifications|liveness-server\.ts|robot-v1|strategy-engine|capacity-server/);
  const publicRoute = readFileSync(resolve(base, "app/api/coinops-service-health/route.ts"), "utf8");
  assert.doesNotMatch(publicRoute, /observeControlPlane|finish_|claim_|record_|setInterval|setTimeout/);
});
