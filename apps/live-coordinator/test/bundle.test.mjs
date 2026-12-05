import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPublicBundle, runtimeLock } from "../build.mjs";
import { verifyBundle, bundlePath } from "../src/bundle-integrity.mjs";

const app = fileURLToPath(new URL("..", import.meta.url)), root = resolve(app, "../.."), temp = resolve(app, "test-results");
const require = createRequire(resolve(root, "apps/web/package.json")), ts = require("typescript");
const revision = "f".repeat(40), entry = "apps/web/lib/execution/offline-coordinator-fixture.ts";
const lock = { lockfileVersion: 3, packages: { "": {},
  "node_modules/@supabase/supabase-js": { version: "2.108.2", resolved: "https://registry.npmjs.org/@supabase/supabase-js/-/supabase-js-2.108.2.tgz",
    integrity: "sha512-fixture", dependencies: { "fixture-dependency": "1.0.0" } },
  "node_modules/fixture-dependency": { version: "1.0.0", resolved: "https://registry.npmjs.org/fixture-dependency/-/fixture-dependency-1.0.0.tgz", integrity: "sha512-fixture" },
  "node_modules/next": { version: "14.2.35", integrity: "fixture", resolved: "https://registry.npmjs.org/next/-/next-14.2.35.tgz" } } };
async function sandbox(t) {
  await mkdir(temp, { recursive: true }); const path = await mkdtemp(resolve(temp, "bundle-test-"));
  t.after(async () => { if (!path.startsWith(temp + sep)) throw Error("UNSAFE_TEST_CLEANUP"); await rm(path, { recursive: true, force: true }); });
  return path;
}
async function runtimeSources() {
  const files = new Map();
  for (const name of (await readdir(resolve(app, "src"))).filter(name => name.endsWith(".mjs")))
    files.set(name, await readFile(resolve(app, "src", name)));
  return files;
}
async function build(output, patch = {}) {
  const sources = new Map([[entry, 'import {createClient} from "@supabase/supabase-js";\nimport {value} from "./offline-value";\nexport const COORDINATOR_ADAPTER_PROTOCOL:number=1;\nexport const createCoordinatorAdapter=()=>({protocol:1,observe:async()=>({status:"OBSERVED"}),value,createClient});'],
    ["apps/web/lib/execution/offline-value.ts", "import 'server-only';\nexport const value:number=25;"],
    ["apps/web/lib/supabase/.env", "PRIVATE_DATA_MUST_NEVER_BE_COPIED"]]);
  return buildPublicBundle({ repositoryRoot: root, entry, output, revision, sources,
    runtimeSources: await runtimeSources(), ts, appLock: lock, ...patch });
}

test("compiled public bundle is byte-reproducible, scope-limited and has no Next/TS/runtime secrets", async t => {
  const base = await sandbox(t), first = resolve(base, "one"), second = resolve(base, "two");
  const a = await build(first), b = await build(second);
  assert.equal(a.manifestSha256, b.manifestSha256); assert.deepEqual(a.manifest.files, b.manifest.files);
  assert.ok(a.manifest.files.every(f => !/node_modules|\.env|\.test\./.test(f.path)));
  const pkg = JSON.parse(await readFile(resolve(first, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies, { "@supabase/supabase-js": "2.108.2" }); assert.equal(pkg.dependencies.next, undefined);
  const verified = await verifyBundle(first, { expectedManifestSha256: a.manifestSha256, requireTrustedHash: true });
  assert.equal(verified.manifest.entry, "canonical/apps/web/lib/execution/offline-coordinator-fixture.mjs");
  const code = await readFile(verified.entry, "utf8"); assert.doesNotMatch(code, /:number/);
  assert.match(code, /offline-value\.mjs/);
});

test("tampering, untrusted manifest, Node mismatch and unfinished working tree cannot pass integrity", async t => {
  const base = await sandbox(t), out = resolve(base, "bundle"), result = await build(out);
  await assert.rejects(verifyBundle(out, { requireTrustedHash: true }), /TRUST_FAILED/);
  await assert.rejects(verifyBundle(out, { nodeVersion: "v24.0.0" }), /BUNDLE_INVALID/);
  await writeFile(resolve(out, result.manifest.entry), "export const unsafe = true;\n");
  await assert.rejects(verifyBundle(out, { expectedManifestSha256: result.manifestSha256 }), /INTEGRITY_FAILED/);
  const draft = resolve(base, "draft"); await build(draft, { workingTree: true });
  await assert.rejects(verifyBundle(draft), /BUNDLE_INVALID/);
});

test("Next, computed imports, filesystem access, foreign products and hidden config fail at build", async t => {
  const base = await sandbox(t);
  for (const [index, code] of [
    'import {NextResponse} from "next/server"; export const x=NextResponse;',
    'export const x=async(name)=>import(name);',
    'import fs from "node:fs";export const x=fs;',
    'import x from "../../../../onplay-fiscal/secret.ts";export {x};',
    'import x from "../supabase/.env";export {x};',
  ].entries()) await assert.rejects(build(resolve(base, String(index)), { sources: new Map([[entry, code]]) }),
    /COORDINATOR_(?:NEXT_FRAMEWORK_FORBIDDEN|DYNAMIC_IMPORT_DENIED|NODE_IMPORT_DENIED|SOURCE_DENIED|DEPENDENCY_UNRESOLVED)/);
  assert.throws(() => bundlePath(base, "../../outside"), /BUNDLE_PATH_INVALID/);
});

test("runtime npm lock includes only exact transitive integrity-protected dependencies", () => {
  const selected = runtimeLock(lock, new Set(["@supabase/supabase-js"]));
  assert.equal(Object.keys(selected.packageLock.packages).length, 3);
  assert.equal(selected.packageLock.packages["node_modules/next"], undefined);
  assert.throws(() => runtimeLock(lock, new Set(["next"])), /EXTERNAL_DENIED/);
  const broken = structuredClone(lock); delete broken.packages["node_modules/fixture-dependency"].integrity;
  assert.throws(() => runtimeLock(broken, new Set(["@supabase/supabase-js"])), /LOCK_PACKAGE_DENIED/);
  const privateUrl = structuredClone(lock); privateUrl.packages["node_modules/fixture-dependency"].resolved = "https://user:secret@private.invalid/pkg";
  assert.throws(() => runtimeLock(privateUrl, new Set(["@supabase/supabase-js"])), /LOCK_PACKAGE_DENIED/);
});
