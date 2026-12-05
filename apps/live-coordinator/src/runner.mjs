import { fileURLToPath, pathToFileURL } from "node:url";
import { readCoordinatorConfig, COORDINATOR_PROTOCOL, COORDINATOR_FIXTURE_PROTOCOL } from "./config.mjs";
import { createCoordinator } from "./coordinator.mjs";
import { verifyBundle } from "./bundle-integrity.mjs";
import { readOnlyFetch } from "./read-only-fetch.mjs";

const command = process.argv[2];
if (process.argv.length !== 3 || !["--verify", "--once", "--run"].includes(command)) {
  process.stderr.write("COORDINATOR_ARGUMENT_INVALID\n"); process.exitCode = 2;
} else {
  let worker;
  try {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const live = process.env.COINOPS_COORDINATOR_MODE === "LIVE";
    const bundle = await verifyBundle(root, { expectedManifestSha256: process.env.COINOPS_COORDINATOR_BUNDLE_SHA256,
      requireTrustedHash: live });
    if (command === "--verify") {
      process.stdout.write(JSON.stringify({ status: "BUNDLE_VERIFIED", revision: bundle.manifest.revision,
        manifest_sha256: bundle.manifestSha256, files: bundle.manifest.files.length, bytes: bundle.bytes }) + "\n");
    } else {
      const config = readCoordinatorConfig();
      if (config.release !== bundle.manifest.revision) throw Error("COORDINATOR_RELEASE_MISMATCH");
      if (config.mode === "SHADOW") globalThis.fetch = readOnlyFetch(globalThis.fetch);
      const canonical = await import(pathToFileURL(bundle.entry).href);
      if (![COORDINATOR_PROTOCOL, COORDINATOR_FIXTURE_PROTOCOL].includes(canonical.COORDINATOR_ADAPTER_PROTOCOL)
        || typeof canonical.createCoordinatorAdapter !== "function"
        || config.mode === "LIVE" && canonical.COORDINATOR_ADAPTER_PROTOCOL !== COORDINATOR_PROTOCOL)
        throw Error("COORDINATOR_CANONICAL_ADAPTER_INVALID");
      const adapter = await canonical.createCoordinatorAdapter({ scope: config.scope, release: config.release });
      if (adapter?.protocol !== canonical.COORDINATOR_ADAPTER_PROTOCOL || config.mode === "LIVE" && adapter.fixtureOnly === true)
        throw Error("COORDINATOR_CANONICAL_ADAPTER_INVALID");
      worker = createCoordinator({ config, adapter, event: value => process.stdout.write(JSON.stringify(value) + "\n") });
      if (command === "--once") {
        const result = await worker.tick(); await worker.stop();
        process.stdout.write(JSON.stringify(result) + "\n"); if (result.status === "FAILED") process.exitCode = 1;
      } else {
        const stop = () => { void worker.stop().catch(() => { process.exitCode = 1; }); };
        process.once("SIGTERM", stop); process.once("SIGINT", stop); worker.start();
      }
    }
  } catch {
    // Configuration/import errors can contain a path, URL or provider payload.
    // Emit only this bounded diagnostic; never log env, exception or stack.
    process.stderr.write("COORDINATOR_START_FAILED\n"); process.exitCode = 1;
    if (worker) await worker.stop();
  }
}
