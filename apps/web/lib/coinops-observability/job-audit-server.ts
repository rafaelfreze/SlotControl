import "server-only";
import { createServiceRoleClient } from "../supabase/service-role";
import { getCoinOpsServiceTenantId, getSupabaseDataSchema } from "../supabase/env";
import { observeOperationalJob, type OperationalJob } from "./job-audit";

/** Best-effort, service-only diagnostics. Its failure does not change a financial
 * result or make an unavailable ledger appear healthy. No retries are performed. */
export function auditOperationalCron(request: Request, job: OperationalJob, execute: () => Promise<Response>) {
  return observeOperationalJob(request, job, execute, {
    authorized: () => Boolean(process.env.CRON_SECRET
      && request.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`),
    release: process.env.VERCEL_GIT_COMMIT_SHA,
    persist: async (observation) => {
      if (getSupabaseDataSchema() !== "coinops"
        || new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").hostname !== "otdfpmsegjxpqrzisfmi.supabase.co")
        throw new Error("COINOPS_JOB_AUDIT_SCOPE_INVALID");
      const tenant = getCoinOpsServiceTenantId();
      if (!tenant) throw new Error("COINOPS_JOB_AUDIT_SCOPE_INVALID");
      const saved = await createServiceRoleClient(1_500).rpc("record_operational_job_audit", {
        p_tenant_id: tenant, p_observation: observation,
      });
      if (saved.error) throw new Error("COINOPS_JOB_AUDIT_WRITE_FAILED");
    },
    failure: () => { console.error(JSON.stringify({ event: "COINOPS_JOB_AUDIT", code: "COINOPS_JOB_AUDIT_UNAVAILABLE", job })); },
  });
}
