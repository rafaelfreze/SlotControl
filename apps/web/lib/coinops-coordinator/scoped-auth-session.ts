import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export type MachineRole = "coinops_coordinator_writer" | "coinops_executor_fence";
export type MachineSession = { access_token: string; refresh_token: string };
type Settings = { file: string; publicKey: string; role: MachineRole; tenantId: string; shardId: string;
  principalId: string; fetcher?: typeof fetch; now?: () => number };
const ORIGIN = "https://otdfpmsegjxpqrzisfmi.supabase.co";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const failure = () => Error("COINOPS_COORDINATOR_SESSION_INVALID");

/** JWT decoding is a local privilege/scope guard, not authentication. Every
 * database request still passes Supabase signature/session/principal checks. */
export function validateMachineSession(value: unknown, settings: Pick<Settings, "role" | "tenantId" | "shardId" | "principalId">) {
  const session = value as MachineSession;
  if (!session || typeof session.access_token !== "string" || session.access_token.length > 20_000
    || typeof session.refresh_token !== "string" || session.refresh_token.length < 12 || session.refresh_token.length > 4096)
    throw failure();
  let claims: Record<string, any>;
  try {
    const parts = session.access_token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[a-zA-Z0-9_-]+$/.test(part))) throw failure();
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch { throw failure(); }
  const machine = claims.app_metadata?.coinops_machine;
  if (!["coinops_coordinator_writer", "coinops_executor_fence"].includes(settings.role)
    || claims.role !== settings.role || claims.iss !== `${ORIGIN}/auth/v1` || claims.sub !== settings.principalId
    || !UUID.test(claims.session_id ?? "") || !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)
    || machine?.tenant_id !== settings.tenantId || machine?.shard_id !== settings.shardId
    || machine?.kind !== (settings.role === "coinops_coordinator_writer" ? "COORDINATOR" : "EXECUTOR_FENCE")
    || machine?.environment !== "REAL" || machine?.protocol !== 1) throw failure();
  return { session: { access_token: session.access_token, refresh_token: session.refresh_token }, expiresAt: claims.exp * 1000 };
}

async function privateFile(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 30_000
    || process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())) throw failure();
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const checked = await fd.stat();
    if (checked.ino !== info.ino || checked.dev !== info.dev || checked.nlink !== 1) throw failure();
    try { return JSON.parse(await fd.readFile("utf8")); }
    catch { throw failure(); } // Never expose malformed token bytes in SyntaxError.
  } finally { await fd.close(); }
}
async function persist(file: string, session: MachineSession) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = await open(temporary, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify(session)); await fd.sync(); await fd.close();
    await rename(temporary, file);
    if (process.platform !== "win32") {
      const directory = await open(dirname(file), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } catch (error) {
    await fd.close().catch(() => {}); await unlink(temporary).catch(() => {}); throw error;
  }
}

/** One process owns each private session file (separate writer/fence users).
 * Refresh is single-flight and persisted before publishing its new token.
 * A lost response never fabricates a session, changes role or starts trading. */
export function createMachineSessionProvider(settings: Settings) {
  if (!isAbsolute(settings.file) || resolve(settings.file) !== settings.file
    || !UUID.test(settings.principalId) || !UUID.test(settings.tenantId)
    || !/^executor-[0-9]{2,}$/.test(settings.shardId) || !settings.publicKey || settings.publicKey.length > 4096)
    throw failure();
  const fetcher = settings.fetcher ?? fetch, now = settings.now ?? Date.now;
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(settings.publicKey)) {
    try {
      if (JSON.parse(Buffer.from(settings.publicKey.split(".")[1], "base64url").toString("utf8")).role !== "anon") throw failure();
    } catch { throw failure(); }
  }
  let cached: ReturnType<typeof validateMachineSession> | null = null;
  let loading: Promise<string> | null = null;
  let uncertainRefresh = false, retryAfter = 0, invalidSession = false;
  async function tokenOnce() {
    if (invalidSession) throw failure();
    if (!cached) {
      // A symlinked parent directory may expose a file from another service.
      if (await realpath(dirname(settings.file)) !== dirname(settings.file)) throw failure();
      cached = validateMachineSession(await privateFile(settings.file), settings);
    }
    if (cached.expiresAt > now() + 90_000) return cached.session.access_token;
    if (now() < retryAfter) {
      if (cached.expiresAt > now() + 5_000) return cached.session.access_token;
      throw Error("COINOPS_COORDINATOR_SESSION_REFRESH_DEFERRED");
    }
    const deferRefresh = () => {
      // Official Auth returns the active child when its parent refresh token
      // is replayed after a lost response. Each private session has one writer.
      // https://supabase.com/docs/guides/auth/sessions
      uncertainRefresh = true; retryAfter = now() + 5_000;
      if (cached!.expiresAt > now() + 5_000) return cached!.session.access_token;
      throw Error("COINOPS_COORDINATOR_SESSION_REFRESH_UNCERTAIN");
    };
    let response: Response;
    try {
      response = await fetcher(`${ORIGIN}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { apikey: settings.publicKey, "content-type": "application/json", "x-client-info": "coinops-machine-auth/1" },
        body: JSON.stringify({ refresh_token: cached.session.refresh_token }) });
    } catch { return deferRefresh(); }
    if (!response.ok) {
      // Auth never becomes service_role or an operator session on failure.
      if (response.status >= 500 || response.status === 429 || response.status === 408) return deferRefresh();
      invalidSession = true;
      throw Error("COINOPS_COORDINATOR_SESSION_REFRESH_FAILED");
    }
    let next: ReturnType<typeof validateMachineSession>;
    let payload: unknown;
    try { payload = await response.json(); } catch { return deferRefresh(); }
    try { next = validateMachineSession(payload, settings); }
    catch { invalidSession = true; throw failure(); }
    if (next.expiresAt <= now() + 90_000) { invalidSession = true; throw failure(); }
    // If storage fails, keep the persisted parent. Auth's documented parent
    // recovery returns this child on the next serialized refresh attempt.
    try { await persist(settings.file, next.session); } catch { return deferRefresh(); }
    cached = next; uncertainRefresh = false; retryAfter = 0;
    return next.session.access_token;
  }
  return {
    accessToken() {
      if (!loading) loading = tokenOnce().finally(() => { loading = null; });
      return loading;
    },
    status() { return { role: settings.role, refresh_uncertain: uncertainRefresh,
      expires_at: cached ? new Date(cached.expiresAt).toISOString() : null }; },
  };
}
