import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { buildPublicBundle } from "../build.mjs";

export async function buildCompiledFixture(output, nodeVersion = process.version) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const require = createRequire(resolve(root, "apps/web/package.json")), ts = require("typescript");
  const entry = "apps/web/lib/execution/offline-compiled-fixture.ts";
  const source = `export {handleLiveCron} from "./live-cron-server";
export {advanceLiveRun} from "./robot-v1-live-server";
export {STRATEGY_VERSION} from "./strategy-engine";
export {liveClientOrderId} from "./robot-v1-live-cycle";
export {ENTRY_PRIORITY_POLICY} from "./monthly-slot-policy";`;
  const completeSource = `${source}\nexport {LiveReadUnavailable} from "./live-read-error";`;
  const appLock = JSON.parse(await readFile(resolve(root, "apps/web/package-lock.json"), "utf8"));
  return buildPublicBundle({ repositoryRoot: root, output, revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    workingTree: true, entry, sourceOverrides: new Map([[entry, completeSource]]), appLock, ts, nodeVersion });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || process.argv.length > 4) throw Error("OFFLINE_ARGUMENT_INVALID");
  const out = resolve(process.argv[2]); await mkdir(out, { recursive: true });
  const result = await buildCompiledFixture(out, process.argv[3] ?? process.version);
  console.log(JSON.stringify({ status: "OFFLINE_FIXTURE_BUNDLE_ONLY", manifest_sha256: result.manifestSha256,
    source_modules: result.manifest.source_modules, bytes: result.bytes, node_version: result.manifest.node_version }));
}
