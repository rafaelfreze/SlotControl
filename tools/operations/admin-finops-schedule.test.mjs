import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("administrative supplier collection has no cron; every operational schedule is preserved", () => {
  const { crons } = JSON.parse(read("apps/web/vercel.json"));
  assert.deepEqual(crons, [
    { path: "/api/cron/market-regime", schedule: "*/5 * * * *" },
    { path: "/api/cron/exchange-reconciliation", schedule: "*/5 * * * *" },
    { path: "/api/cron/live-execution", schedule: "* * * * *" },
    { path: "/api/cron/live-monitor", schedule: "0 */6 * * *" },
    { path: "/api/cron/coinops-push", schedule: "* * * * *" },
    { path: "/api/cron/coinops-capacity", schedule: "* * * * *" },
    { path: "/api/cron/coinops-watchdog", schedule: "* * * * *" },
    { path: "/api/cron/coinops-asset-health", schedule: "7,37 * * * *" },
  ]);
  assert.equal(4 * 30, 120);
});

test("manual FinOps keeps the existing ADMIN action and anti-duplicate UI guard", () => {
  const route = read("apps/web/app/api/coinops-finops/route.ts");
  assert.match(route, /const scope = await requireFinopsAdmin\(\)/);
  assert.match(route, /payload\.action === "SYNC"/);
  assert.match(route, /await syncFinops\(scope\)/);
  const panel = read("apps/web/app/custos-operacao/finops-panel.tsx");
  assert.match(panel, /if \(syncInFlight\.current\) return/);
  assert.match(panel, /JSON\.stringify\(\{ action: "SYNC" \}\)/);
  assert.match(panel, /sob demanda/);
  assert.doesNotMatch(panel, /Fornecedores: a cada 6h/);
});
