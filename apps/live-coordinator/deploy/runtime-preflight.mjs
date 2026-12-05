import { access, lstat, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyBundle } from "../src/bundle-integrity.mjs";

/** Read/import only. Run as the actual service UID, with env -i and without
 * its private EnvironmentFile. Importing does not construct an adapter, read a
 * machine session, create a DB client, claim authority or execute a cycle. */
export async function serviceRuntimePreflight({ bundle, revision, manifestSha256,
  nodeVersion = process.version, importer = url => import(url), denyNetwork = true }) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? "") || !/^[a-f0-9]{64}$/.test(manifestSha256 ?? "")
    || nodeVersion !== "v24.21.0") throw Error("COORDINATOR_SERVICE_TARGET_INVALID");
  const proof = await verifyBundle(bundle, { expectedManifestSha256: manifestSha256, requireTrustedHash: true, nodeVersion });
  if (proof.manifest.revision !== revision) throw Error("COORDINATOR_SERVICE_RELEASE_MISMATCH");
  const checked = new Set();
  async function readable(path) {
    if (checked.has(path)) return; checked.add(path);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw Error("COORDINATOR_SERVICE_CODE_SYMLINK");
    await access(path, constants.R_OK | (info.isDirectory() ? constants.X_OK : 0));
  }
  const actual = await realpath(bundle); await readable(actual);
  for (const file of proof.manifest.files) {
    let path = resolve(actual, file.path); await readable(path);
    for (path = dirname(path); path !== actual; path = dirname(path)) await readable(path);
  }
  const originalFetch = globalThis.fetch;
  if (denyNetwork) globalThis.fetch = () => { throw Error("COORDINATOR_PREFLIGHT_NETWORK_FORBIDDEN"); };
  try {
    const adapter = await importer(pathToFileURL(proof.entry).href);
    if (adapter.COORDINATOR_ADAPTER_PROTOCOL !== 2 || typeof adapter.createCoordinatorAdapter !== "function")
      throw Error("COORDINATOR_SERVICE_ADAPTER_INVALID");
  } finally { if (denyNetwork) globalThis.fetch = originalFetch; }
  return { status: "SERVICE_USER_READ_IMPORT_PASS", revision, manifest_sha256: manifestSha256 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 5 || typeof process.getuid !== "function" || process.getuid() === 0)
      throw Error("COORDINATOR_NONROOT_PREFLIGHT_REQUIRED");
    const result = await serviceRuntimePreflight({ bundle: process.argv[2], revision: process.argv[3], manifestSha256: process.argv[4] });
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch { process.stderr.write("COORDINATOR_SERVICE_PREFLIGHT_FAILED\n"); process.exitCode = 1; }
}
