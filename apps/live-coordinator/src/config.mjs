const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const COORDINATOR_PROTOCOL = 2;
export const COORDINATOR_FIXTURE_PROTOCOL = 1;
export const AUTHORITY_SOURCE = "NODE_COORDINATOR";

export function validateScope(scope) {
  if (!scope || scope.product !== "CoinOps" || scope.projectRef !== "otdfpmsegjxpqrzisfmi"
    || scope.schema !== "coinops" || scope.environment !== "REAL" || !UUID.test(scope.tenantId ?? "")
    || !/^executor-[0-9]{2,}$/.test(scope.shardId ?? "")) throw Error("COORDINATOR_SCOPE_INVALID");
  return Object.freeze({ product: scope.product, projectRef: scope.projectRef, schema: scope.schema,
    environment: scope.environment, tenantId: scope.tenantId, shardId: scope.shardId });
}
function number(env, key, fallback, min, max) {
  const value = env[key] === undefined ? fallback : Number(env[key]);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error("COORDINATOR_CONFIG_INVALID");
  return value;
}
export function readCoordinatorConfig(env = process.env) {
  const mode = env.COINOPS_COORDINATOR_MODE ?? "SHADOW";
  if (!["SHADOW", "LIVE"].includes(mode)) throw Error("COORDINATOR_MODE_INVALID");
  if (mode === "LIVE" && env.COINOPS_COORDINATOR_LIVE_ENABLED !== "true") throw Error("COORDINATOR_LIVE_DISABLED");
  if (mode === "SHADOW" && Object.entries(env).some(([name, value]) => value && (
    ["SUPABASE_SERVICE_ROLE_KEY", "COINOPS_EXECUTOR_HMAC_SECRET", "COINOPS_EXECUTOR_SHARDS_JSON", "BINANCE_API_KEY", "BINANCE_API_SECRET"].includes(name)
    || /^COINOPS_EXECUTOR_[0-9]+_CONFIG_JSON$/.test(name)))) throw Error("COORDINATOR_SHADOW_PRIVILEGED_ENV_FORBIDDEN");
  if (mode === "LIVE" || env.NEXT_PUBLIC_SUPABASE_URL) {
    let url;
    try { url = new URL(env.NEXT_PUBLIC_SUPABASE_URL); } catch { throw Error("COORDINATOR_PROJECT_INVALID"); }
    if (url.origin !== "https://otdfpmsegjxpqrzisfmi.supabase.co" || url.pathname !== "/" || url.search || url.hash
      || url.username || url.password) throw Error("COORDINATOR_PROJECT_INVALID");
  }
  const scope = validateScope({ product: "CoinOps", projectRef: "otdfpmsegjxpqrzisfmi", schema: env.SUPABASE_DATA_SCHEMA,
    environment: "REAL", tenantId: env.COINOPS_SERVICE_TENANT_ID, shardId: env.COINOPS_COORDINATOR_SHARD_ID });
  const release = env.COINOPS_COORDINATOR_RELEASE;
  if (!SHA.test(release ?? "")) throw Error("COORDINATOR_RELEASE_INVALID");
  return Object.freeze({ mode, scope, release,
    intervalMs: number(env, "COINOPS_COORDINATOR_INTERVAL_MS", 60_000, 60_000, 600_000),
    cycleTimeoutMs: number(env, "COINOPS_COORDINATOR_CYCLE_TIMEOUT_MS", 240_000, 10_000, 600_000),
    renewEveryMs: number(env, "COINOPS_COORDINATOR_RENEW_MS", 30_000, 1_000, 60_000) });
}

/** An acquired lease never substitutes a fresh SQL assertion at dispatch. */
export function validateAuthority(value, scope, ownerId, now = Date.now()) {
  if (!value || value.tenantId !== scope.tenantId || value.shardId !== scope.shardId
    || value.ownerId !== ownerId || !UUID.test(ownerId) || value.source !== AUTHORITY_SOURCE
    || !Number.isSafeInteger(value.generation) || value.generation < 1
    || typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))
    || Date.parse(value.expiresAt) <= now || Date.parse(value.expiresAt) > now + 15 * 60_000)
    throw Error("COORDINATOR_AUTHORITY_INVALID");
  return { tenantId: value.tenantId, shardId: value.shardId, ownerId,
    generation: value.generation, source: value.source, expiresAt: value.expiresAt };
}
