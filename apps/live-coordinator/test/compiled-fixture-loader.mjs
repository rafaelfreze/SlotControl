import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Fixture injection only. Loads the already-compiled canonical graph without
 * changing any financial decision; never included in a production bundle. */
export function installCompiledFixtureLoader(bundleRoot) {
  let patched = 0, loaded = 0;
  const hooks = registerHooks({ load(url, context, nextLoad) {
    if (!url.startsWith("file:")) return nextLoad(url, context);
    const path = fileURLToPath(url).replaceAll("\\", "/");
    if (/\/node_modules\/next\//.test(path)) throw Error("OFFLINE_NEXT_FRAMEWORK_FORBIDDEN");
    if (!path.startsWith(bundleRoot.replaceAll("\\", "/") + "/canonical/") || !path.endsWith(".mjs")) return nextLoad(url, context);
    let source = readFileSync(fileURLToPath(url), "utf8"); loaded++;
    if (path.endsWith("/supabase/service-role.mjs")) {
      patched++; source += "\ncreateServiceRoleClient=()=>globalThis.__coinopsOffline.createClient();\n";
    }
    if (path.endsWith("/execution/live-executor-transport.mjs")) {
      patched++;
      for (const name of ["readLiveExecutorState", "readLiveExecutorOrder", "readLiveExecutorOrderBatch",
        "readLiveExecutorTrades", "readLiveExecutorOrderObservation", "readLiveExecutorHealth"])
        source += `\n${name}=(...args)=>globalThis.__coinopsOffline.${name}(...args);\n`;
      for (const name of ["createLiveExecutorOrder", "cancelLiveExecutorOrder", "proveLiveExecutorUnsentOrder"])
        source += `\n${name}=()=>{globalThis.__coinopsOffline.stats.financial_attempts++;throw Error("OFFLINE_FINANCIAL_TRANSPORT_FORBIDDEN");};\n`;
    }
    if (path.endsWith("/execution/live-executor-health.mjs")) {
      patched++; source += "\nloadLiveEngineExecutorStatus=(...args)=>globalThis.__coinopsOffline.readHealthStatus(...args);\n";
    }
    if (path.endsWith("/execution/robot-v1-live-server.mjs")) {
      source = source.replace("    errorCode = error instanceof Error && /^COINOPS_",
        '    globalThis.__coinopsOffline.stats.unexpected.push({stage,error:String(error)});\n    errorCode = error instanceof Error && /^COINOPS_');
      source += "\nexport const __offlineLeaseFunctions=Object.freeze({claim,renewLease,release});\n";
    }
    return { format: "module", source, shortCircuit: true };
  } });
  return { close: () => hooks.deregister(), stats: () => ({ loaded, patched }) };
}
