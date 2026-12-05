import { createClient as createSupabaseClient } from "@supabase/supabase-js";

import { getCoinOpsServiceTenantId, getSupabaseDataSchema } from "./env";
import { fetchOperationalData } from "./no-store-fetch";
import { WORKLOAD_CODE_SHA256 } from "./workload-fingerprint.generated";
import { createScopedCoordinatorClient } from "../coinops-coordinator/scoped-client";

export function createServiceRoleClient(requestTimeoutMs?: number) {
  if (process.env.COINOPS_COORDINATOR_MODE === "LIVE") {
    if (process.env.SUPABASE_SERVICE_ROLE_KEY) throw Error("COINOPS_COORDINATOR_PRIVILEGED_KEY_FORBIDDEN");
    return createScopedCoordinatorClient(requestTimeoutMs);
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Supabase service role env vars are missing.");
  }

  const dataSchema = getSupabaseDataSchema();
  const coinOpsServiceTenantId = getCoinOpsServiceTenantId();

  return createSupabaseClient(supabaseUrl, serviceRoleKey, {
    db: {
      schema: dataSchema
    },
    global: {
      fetch: requestTimeoutMs ? (input, init) => fetchOperationalData(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs) }) : fetchOperationalData,
      ...(dataSchema === "coinops"
        ? { headers: { "x-coinops-workload-sha256": WORKLOAD_CODE_SHA256,
          "x-client-info": `coinops-server/${/^[a-f0-9]{40}$/i.test(process.env.VERCEL_GIT_COMMIT_SHA ?? "")
            ? process.env.VERCEL_GIT_COMMIT_SHA!.toLowerCase() : "unversioned"}`,
          ...(coinOpsServiceTenantId ? { "x-coinops-tenant-id": coinOpsServiceTenantId } : {}) } }
        : {})
    },
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
}
