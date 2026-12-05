import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { buildPublicBundle } from "../build.mjs";

const run = promisify(execFile), app = resolve(import.meta.dirname, ".."), root = resolve(app, "../.."), temp = resolve(app, "test-results");
const require = createRequire(resolve(root, "apps/web/package.json")), ts = require("typescript");
const revision = "f".repeat(40), entry = "apps/web/lib/execution/offline-runner-protocol-fixture.ts";
async function fixture(t, { declared = 2, actual = declared, fixtureOnly = false, mode = "LIVE" } = {}) {
  await mkdir(temp, { recursive: true }); const directory = await mkdtemp(resolve(temp, "runner-v2-"));
  t.after(async () => { assert.ok(directory.startsWith(temp + sep)); await rm(directory, { recursive: true, force: true }); });
  const runtimeSources = new Map();
  for (const name of (await readdir(resolve(app, "src"))).filter(name => name.endsWith(".mjs")))
    runtimeSources.set(name, await readFile(resolve(app, "src", name)));
  const source = `export const COORDINATOR_ADAPTER_PROTOCOL=${declared};
    export const createCoordinatorAdapter=async()=>({protocol:${actual},fixtureOnly:${fixtureOnly},
      capabilities:{financialFencing:1,sharedAuthority:1,nativeGenerationFencing:1,scopedDatabaseCredential:1},
      assertLiveReadiness:async()=>true,observe:async()=>({status:'OBSERVED'}),
      execute:async()=>({status:'RUNNER_FIXTURE_EXECUTED'})});`;
  const built = await buildPublicBundle({ repositoryRoot: root, output: directory, entry, revision,
    sources: new Map([[entry, source]]), runtimeSources, ts, appLock: { lockfileVersion: 3, packages: { "": {} } } });
  const env = Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP"].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  Object.assign(env, { COINOPS_COORDINATOR_MODE: mode, COINOPS_COORDINATOR_LIVE_ENABLED: "true",
    NEXT_PUBLIC_SUPABASE_URL: "https://otdfpmsegjxpqrzisfmi.supabase.co", SUPABASE_DATA_SCHEMA: "coinops",
    COINOPS_SERVICE_TENANT_ID: "00000000-0000-4000-8000-000000000002", COINOPS_COORDINATOR_SHARD_ID: "executor-02",
    COINOPS_COORDINATOR_RELEASE: revision, COINOPS_COORDINATOR_BUNDLE_SHA256: built.manifestSha256 });
  return () => run(process.execPath, [resolve(directory, "runtime/src/runner.mjs"), "--once"], { env, timeout: 5000 });
}

test("runner accepts a protocol2 canonical contract without any shard authority adapter", async t => {
  const execute = await fixture(t), result = await execute();
  assert.match(result.stdout, /RUNNER_FIXTURE_EXECUTED/); assert.equal(result.stderr, "");
});

test("runner LIVE rejects protocol1, fixture-only adapters and mismatched declared protocol before execution", async t => {
  for (const options of [{ declared: 1, fixtureOnly: true }, { fixtureOnly: true }, { declared: 2, actual: 1 }]) {
    const execute = await fixture(t, options);
    await assert.rejects(execute(), error => error.code === 1 && error.stderr === "COORDINATOR_START_FAILED\n"
      && !error.stdout.includes("RUNNER_FIXTURE_EXECUTED"));
  }
});

test("runner preserves protocol1 SHADOW observation without enabling financial authority", async t => {
  const execute = await fixture(t, { declared: 1, mode: "SHADOW" }), result = await execute();
  assert.match(result.stdout, /OBSERVED/); assert.doesNotMatch(result.stdout, /RUNNER_FIXTURE_EXECUTED/);
});
