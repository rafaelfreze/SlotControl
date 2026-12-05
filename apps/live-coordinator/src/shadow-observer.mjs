import { validateScope } from "./config.mjs";

const RPC = "read_coinops_coordinator_shadow";
const UNCONFIGURED = Object.freeze({ status: "SHADOW_UNCONFIGURED" });
/** Prepared GET-only reader. No credential/RPC is provisioned by this code.
 * A grant must be separately certified and must never be service_role. */
export function createShadowObserver({ scope: inputScope, grant, verifyGrant, fetcher = fetch, now = Date.now }) {
  const scope = validateScope(inputScope);
  if (!grant) return async () => UNCONFIGURED;
  if (grant.projectRef !== scope.projectRef || grant.schema !== scope.schema || grant.tenantId !== scope.tenantId
    || grant.shardId !== scope.shardId || grant.role !== "coinops_coordinator_reader"
    || typeof verifyGrant !== "function" || typeof grant.token !== "string" || grant.token.length < 20
    || !Number.isFinite(Date.parse(grant.expiresAt)) || Date.parse(grant.expiresAt) <= now())
    throw Error("COORDINATOR_SHADOW_GRANT_INVALID");
  let claims;
  try { claims = JSON.parse(Buffer.from(grant.token.split(".")[1], "base64url").toString()); }
  catch { throw Error("COORDINATOR_SHADOW_GRANT_INVALID"); }
  if (claims.role !== "coinops_coordinator_reader" || claims.coinops_tenant_id !== scope.tenantId
    || claims.coinops_shard_id !== scope.shardId || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now())
    throw Error("COORDINATOR_SHADOW_GRANT_INVALID");
  // Client-side claims only reject unsuitable keys. Signature/authorization,
  // grants and tenant isolation remain server-side RLS/ACL requirements.
  return async ({ signal } = {}) => {
    if (Date.parse(grant.expiresAt) <= now() || claims.exp * 1000 <= now()) throw Error("COORDINATOR_SHADOW_GRANT_EXPIRED");
    if (await verifyGrant({ scope, grant, signal }) !== true) throw Error("COORDINATOR_SHADOW_GRANT_UNCERTIFIED");
    const url = new URL(`https://${scope.projectRef}.supabase.co/rest/v1/rpc/${RPC}`);
    url.searchParams.set("p_tenant_id", scope.tenantId); url.searchParams.set("p_shard_id", scope.shardId);
    const result = await fetcher(url, { method: "GET", cache: "no-store", redirect: "error",
      headers: { authorization: `Bearer ${grant.token}`, apikey: grant.token, "accept-profile": "coinops" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000) });
    if (!result.ok) throw Error("COORDINATOR_SHADOW_READ_FAILED");
    const data = await result.json();
    if (data?.project_ref !== scope.projectRef || data.schema !== "coinops" || data.tenant_id !== scope.tenantId
      || data.shard_id !== scope.shardId || data.environment !== "REAL"
      || !Number.isSafeInteger(data.engine_count) || data.engine_count < 0
      || typeof data.observed_at !== "string" || !Number.isFinite(Date.parse(data.observed_at))
      || Math.abs(now() - Date.parse(data.observed_at)) > 60_000)
      throw Error("COORDINATOR_SHADOW_RESPONSE_INVALID");
    return { status: "OBSERVED", engineCount: data.engine_count, observedAt: data.observed_at };
  };
}
