import { ExecutorRejection } from "./security.mjs";

const BASE = "https://otdfpmsegjxpqrzisfmi.supabase.co";
const NATIVE_FIELDS = ["operator_id", "exchange_account_id", "trading_engine_id", "environment", "executor_shard_id", "symbol", "quote_asset"];
const fail = () => { throw new ExecutorRejection("EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE", 503); };

/** Only this executor's separate restricted Auth principal is accepted. Token
 * provisioning/refresh belongs to the shared official scoped session provider.
 * There is no service-role fallback, alternate URL, retry or financial RPC. */
export function createCoordinatorAuthorityReader({ publicApiKey, getAccessToken, tenantId, shardId,
  fetcher = fetch, now = Date.now, baseUrl = BASE }) {
  if (baseUrl !== BASE || typeof publicApiKey !== "string" || !publicApiKey || typeof getAccessToken !== "function"
    || !/^[a-f0-9-]{36}$/i.test(tenantId ?? "") || !/^executor-[0-9]{2,4}$/.test(shardId ?? "")) fail();
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(publicApiKey)) {
    try { if (JSON.parse(Buffer.from(publicApiKey.split(".")[1], "base64url").toString("utf8")).role !== "anon") fail(); }
    catch { fail(); }
  }
  async function rpc(name, payload, signal) {
    if (!["read_live_coordinator_authority", "live_coordinator_authority"].includes(name)) fail();
    const token = await getAccessToken();
    let claims;
    try { claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")); } catch { fail(); }
    const machine = claims?.app_metadata?.coinops_machine;
    // The remote JWT verifier authenticates the signature. These local checks
    // additionally prevent accidentally deploying a wider platform credential.
    if (claims.role !== "coinops_executor_fence" || machine?.tenant_id !== tenantId || machine?.shard_id !== shardId
      || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= now()) fail();
    let response;
    try {
      response = await fetcher(`${BASE}/rest/v1/rpc/${name}`, { method: "POST", cache: "no-store", redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000),
        headers: { "content-type": "application/json", accept: "application/json", "content-profile": "coinops",
          "accept-profile": "coinops", "x-client-info": "coinops-executor-authority/1",
          apikey: publicApiKey, authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
      if (!response.ok) fail();
      return await response.json();
    } catch { fail(); }
  }
  async function verifyPermit({ scope, permit, phase, signal }) {
    if (!/^[a-f0-9]{64}$/.test(permit ?? "") || scope.executor_shard_id !== shardId
      || !["ACTIVE", "BARRIER_PENDING"].includes(phase)) fail();
    const native = Object.fromEntries(NATIVE_FIELDS.map(k => [k, scope[k]]));
    const data = await rpc("read_live_coordinator_authority", { p_scope: native, p_handle: permit,
      p_phase: phase === "BARRIER_PENDING" ? "PREPARING" : "ACTIVE" }, signal);
    if (data === null) return null;
    if (data.tenant_id !== tenantId || data.shard_id !== shardId || data.phase !== phase || typeof data.control !== "boolean"
      || data.state !== (phase === "BARRIER_PENDING" ? "PREPARING" : "ACTIVE")
      || NATIVE_FIELDS.some(k => k !== "executor_shard_id" && data[k] !== scope[k])) fail();
    return { protocol: 1, scope: { ...native, product_id: data.product_id, tenant_id: data.tenant_id, run_id: data.run_id },
      owner_id: data.owner_id, generation: data.generation, source: data.source, control: data.control,
      expires_at: data.expires_at, observed_at: data.observed_at, phase: data.phase };
  }
  async function acknowledge({ scope, permit, ack }) {
    if (!/^[a-f0-9]{64}$/.test(permit ?? "") || scope.tenant_id !== tenantId || scope.executor_shard_id !== shardId
      || !ack.settled || !Number.isSafeInteger(ack.barrier_sequence) || ack.barrier_sequence < 1) fail();
    const cpScope = { run_id: scope.run_id, tenant_id: scope.tenant_id, trading_engine_id: scope.trading_engine_id,
      shard_id: scope.executor_shard_id, owner_id: ack.owner_id, generation: ack.generation, source: ack.source, control: ack.control };
    const data = await rpc("live_coordinator_authority", { p_action: "NATIVE_ACK", p_scope: cpScope,
      p_handle: permit, p_outcome: null, p_reconciled: false });
    return data !== null && data.state === "ACTIVE" && Object.entries(cpScope).every(([key, value]) => data[key] === value);
  }
  return Object.freeze({ verifyPermit, acknowledge });
}
