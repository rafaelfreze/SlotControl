import { readFile, lstat, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createHash } from "node:crypto";

export const sha256 = value => createHash("sha256").update(value).digest("hex");
export function bundlePath(root, path) {
  if (typeof path !== "string" || !path || path.includes("\\") || path.split("/").some(s => ["", ".", ".."].includes(s))
    || !/^[a-zA-Z0-9_./@-]+$/.test(path)) throw Error("COORDINATOR_BUNDLE_PATH_INVALID");
  const target = resolve(root, path);
  if (!target.startsWith(resolve(root) + sep)) throw Error("COORDINATOR_BUNDLE_PATH_INVALID");
  return target;
}
export async function verifyBundle(root, { expectedManifestSha256, requireTrustedHash = false, nodeVersion = process.version } = {}) {
  const actualRoot = await realpath(root);
  const bytes = await readFile(resolve(root, "bundle-manifest.json"));
  if (bytes.length > 1_000_000) throw Error("COORDINATOR_BUNDLE_INVALID");
  const hash = sha256(bytes);
  if (requireTrustedHash && !/^[a-f0-9]{64}$/.test(expectedManifestSha256 ?? "")
    || expectedManifestSha256 !== undefined && expectedManifestSha256 !== hash)
    throw Error("COORDINATOR_BUNDLE_TRUST_FAILED");
  let manifest;
  try { manifest = JSON.parse(bytes); } catch { throw Error("COORDINATOR_BUNDLE_INVALID"); }
  if (manifest.protocol !== 1 || !/^[a-f0-9]{40}$/.test(manifest.revision ?? "")
    || manifest.node_version !== nodeVersion || manifest.source_status !== "COMMITTED"
    || !manifest.entry?.startsWith("canonical/") || !Array.isArray(manifest.files)
    || manifest.files.length < 4 || manifest.files.length > 512
    || new Set(manifest.files.map(item => item.path)).size !== manifest.files.length)
    throw Error("COORDINATOR_BUNDLE_INVALID");
  let total = 0;
  for (const file of manifest.files) {
    const path = bundlePath(root, file.path), info = await lstat(path);
    if (!(await realpath(path)).startsWith(actualRoot + sep)) throw Error("COORDINATOR_BUNDLE_PATH_INVALID");
    if (!info.isFile() || info.isSymbolicLink() || !Number.isSafeInteger(file.bytes) || file.bytes < 0
      || info.size !== file.bytes || !/^[a-f0-9]{64}$/.test(file.sha256 ?? ""))
      throw Error("COORDINATOR_BUNDLE_INTEGRITY_FAILED");
    total += info.size;
    if (total > 20_000_000 || sha256(await readFile(path)) !== file.sha256) throw Error("COORDINATOR_BUNDLE_INTEGRITY_FAILED");
  }
  if (!manifest.files.some(file => file.path === manifest.entry)) throw Error("COORDINATOR_BUNDLE_INVALID");
  return { manifest, manifestSha256: hash, bytes: total, entry: bundlePath(root, manifest.entry) };
}
